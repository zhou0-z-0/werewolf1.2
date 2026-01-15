const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.status(200).send('ok'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const rooms = {};
function createRoomId(){return Math.random().toString().slice(2,8)}
function getRoom(id){return rooms[id]}
function listAlive(room){return Object.values(room.players).filter(p=>p.alive)}
function shuffle(a){return a.map(v=>({v,r:Math.random()})).sort((x,y)=>x.r-y.r).map(o=>o.v)}
function deriveTeam(role){ if(['白狼王','狼人'].includes(role)) return 'wolf'; if(role==='野孩子') return 'villager'; return 'villager'; }
function findBySeat(room, seat){const sid=room.seats[seat]; return sid?room.players[sid]:null}
function isWolfTeam(room, p){ if(!p) return false; if(p.role==='野孩子' && p.metadata?.convertedToWolf) return true; return ['白狼王','狼人'].includes(p.role); }
function log(room,msg){room.state.history.push({t:Date.now(),msg})}
function broadcast(roomId){const room=rooms[roomId]; if(!room) return; const pub={roomId,hostId:room.hostId,settings:room.settings,state:room.state,players:Object.values(room.players).map(p=>({id:p.id,name:p.name,seat:p.seat,alive:p.alive,connected:p.connected,isHost:p.isHost})),seats:room.seats.map(sid=>{const p=sid?room.players[sid]:null;return p?{seat:p.seat,name:p.name,alive:p.alive}:null})}; io.to(roomId).emit('room:update', pub)}

function publicRoomInfo(room){
  const joined = Object.values(room.players).length;
  const max = room.settings.maxPlayers;
  const free = room.seats.findIndex(s=>!s) !== -1;
  const joinable = room.state.phase==='lobby' && free;
  return {
    roomId: room.roomId,
    createdAt: room.createdAt,
    phase: room.state.phase,
    day: room.state.day,
    joined,
    max,
    joinable
  };
}

io.on('connection', (socket)=>{
  socket.on('rooms:list', (payload={}, ack)=>{
    const { keyword='', joinableOnly=true } = payload||{};
    let list = Object.values(rooms).map(publicRoomInfo);
    if (joinableOnly) list = list.filter(r=>r.joinable);
    const kw = String(keyword||'').trim();
    if (kw) list = list.filter(r=> (r.roomId||'').includes(kw));
    list.sort((a,b)=> new Date(b.createdAt) - new Date(a.createdAt));
    const out = list.slice(0,80).map(r=>({
      roomId: r.roomId,
      phase: r.phase,
      day: r.day,
      joined: r.joined,
      max: r.max,
      joinable: r.joinable
    }));
    if (typeof ack === 'function') ack(out);
  });

  socket.on('room:create', ({name,maxPlayers=7,roles})=>{
    const roomId=createRoomId();
    const room={roomId,hostId:socket.id,createdAt:new Date(),players:{},seats:new Array(maxPlayers).fill(null),settings:{maxPlayers,rolesPool:Array.isArray(roles)&&roles.length?roles:['白狼王','狼人','预言家','女巫','猎人','守卫','野孩子'],timers:{nightSec:40,dayDiscussSec:90,voteSec:30,selectSec:25},rules:{witchSelfSaveOnlyFirstNight:false}},state:{phase:'lobby',day:0,firstNight:true,order:['night-guard','night-seer','night-wolf','night-witch','night-wildchild'],pending:{guardTarget:null,seerTarget:null,wolfTarget:null,witchSave:null,witchPoisonTarget:null,wwKingRevengeTarget:null,hunterShotTarget:null,votes:{}},lastNight:{killedByWolf:null,savedByWitch:false,poisonedTargets:[]},history:[]}};
    rooms[roomId]=room; socket.join(roomId); addPlayer(room,socket,name,true); broadcast(roomId); socket.emit('room:created',{roomId});
  });
  socket.on('room:join', ({roomId,name})=>{const room=getRoom(roomId); if(!room) return socket.emit('error','房间不存在'); const free=room.seats.findIndex(s=>!s); if(free===-1) return socket.emit('error','房间已满'); socket.join(roomId); addPlayer(room,socket,name||`玩家${socket.id.slice(0,4)}`); broadcast(roomId); io.to(roomId).emit('chat',{sys:true,text:`${name||'一位玩家'} 加入`});});
  socket.on('player:rename', ({roomId,name})=>{const room=getRoom(roomId); if(!room) return; const p=room.players[socket.id]; if(!p) return; p.name=name||p.name; broadcast(roomId)});
  socket.on('host:updateRoles', ({roomId,rolesPool})=>{const room=getRoom(roomId); if(!room) return; if(room.hostId!==socket.id) return socket.emit('error','仅房主可改'); if(!Array.isArray(rolesPool)) return socket.emit('error','参数错误'); const wolves=rolesPool.filter(r=>['白狼王','狼人'].includes(r)).length; if(wolves<1) return socket.emit('error','至少 1 狼'); room.settings.rolesPool=rolesPool.slice(0,room.settings.maxPlayers); broadcast(roomId)});
  socket.on('game:start', ({roomId})=>{const room=getRoom(roomId); if(!room) return; if(room.hostId!==socket.id) return socket.emit('error','仅房主可开局'); const n=Object.values(room.players).length; if(n!==room.settings.maxPlayers) return socket.emit('error',`需要 ${room.settings.maxPlayers} 人`); assignRoles(room); room.state.day=1; room.state.firstNight=true; setPhase(room,'night-guard'); notifyRoles(room); log(room,'开始');});

  socket.on('chat:send', ({roomId,text})=>{const room=getRoom(roomId); if(!room) return; const p=room.players[socket.id]; if(!p||!p.alive) return; const phase=room.state.phase; if(phase.startsWith('night')){ if(isWolfTeam(room,p)){ Object.values(room.players).filter(pp=>isWolfTeam(room,pp)).forEach(pp=>io.to(pp.id).emit('chat',{name:p.name,text,night:true})) } } else { io.to(roomId).emit('chat',{name:p.name,text}) }});

  socket.on('action:guard', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='守卫'||room.state.phase!=='night-guard') return; if(p.metadata.guardedLast===targetSeat) return socket.emit('error','不能连守'); room.state.pending.guardTarget=targetSeat; p.metadata.guardedLast=targetSeat; socket.emit('ok','已守护'); tryAdvanceNight(room)});
  socket.on('action:seer', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='预言家'||room.state.phase!=='night-seer') return; room.state.pending.seerTarget=targetSeat; const t=findBySeat(room,targetSeat); const isWolf=!!t && isWolfTeam(room,t); socket.emit('seer:result',{targetSeat,isWolf}); tryAdvanceNight(room)});
  socket.on('action:wolfKill', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(!isWolfTeam(room,p)||room.state.phase!=='night-wolf') return; room.state.pending.wolfTarget=targetSeat; Object.values(room.players).forEach(pp=>{ if(isWolfTeam(room,pp)) io.to(pp.id).emit('wolf:target',{targetSeat})}); tryAdvanceNight(room)});
  socket.on('action:witchSave', ({roomId,save})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='女巫'||room.state.phase!=='night-witch') return; if(p.metadata.usedSkills?.witchSave) return socket.emit('error','解药用尽'); const wolfTarget=room.state.pending.wolfTarget; if(wolfTarget==null) return socket.emit('error','无狼刀'); room.state.pending.witchSave=!!save; if(save){ p.metadata.usedSkills=p.metadata.usedSkills||{}; p.metadata.usedSkills.witchSave=true; } socket.emit('ok', save?'已救':'未救'); tryAdvanceNight(room)});
  socket.on('action:witchPoison', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='女巫'||room.state.phase!=='night-witch') return; if(p.metadata.usedSkills?.witchPoison) return socket.emit('error','毒药用尽'); if(targetSeat==null) return socket.emit('error','请选择'); room.state.pending.witchPoisonTarget=targetSeat; p.metadata.usedSkills=p.metadata.usedSkills||{}; p.metadata.usedSkills.witchPoison=true; const t=findBySeat(room,targetSeat); if(t) t.isPoisoned=true; socket.emit('ok','已下毒'); tryAdvanceNight(room)});
  socket.on('action:wildChildSetIdol', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='野孩子'||room.state.phase!=='night-wildchild') return; if(p.metadata.chosenIdol!=null) return socket.emit('error','已选择'); p.metadata.chosenIdol=targetSeat; socket.emit('ok','已设置'); tryAdvanceNight(room)});

  socket.on('vote:day', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(room.state.phase!=='day-vote'||!p.alive) return; room.state.pending.votes[p.seat]=targetSeat; io.to(roomId).emit('vote:update', room.state.pending.votes)});
  socket.on('host:triggerCountVote', ({roomId})=>{const room=getRoom(roomId); if(!room||room.hostId!==socket.id) return; if(room.state.phase!=='day-vote') return; const tally={}; Object.entries(room.state.pending.votes).forEach(([_,to])=>{tally[to]=(tally[to]||0)+1}); let max=-1,killed=null; for(const [seatStr,cnt] of Object.entries(tally)){const seat=Number(seatStr); if(cnt>max){max=cnt;killed=seat}else if(cnt===max){killed=null}} if(killed!=null){const t=findBySeat(room,killed); if(t&&t.alive){ kill(room,t,{reason:'vote'}); log(room,`出局：${killed}`) }} resolveDeathsAndCheck(room,{after:'day-vote'})});
  socket.on('ability:wwKingRevenge', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='白狼王') return; room.state.pending.wwKingRevengeTarget=targetSeat; socket.emit('ok','已选择')});
  socket.on('ability:hunterShoot', ({roomId,targetSeat})=>{const room=getRoom(roomId); const p=room?.players[socket.id]; if(!room||!p) return; if(p.role!=='猎人') return; room.state.pending.hunterShotTarget=targetSeat; socket.emit('ok','已选择')});
});

function addPlayer(room,socket,name,isHost=false){const free=room.seats.findIndex(s=>!s); if(free===-1){socket.emit('error','满'); return} room.players[socket.id]={id:socket.id,name:name||`玩家${socket.id.slice(0,4)}`,seat:free,role:null,alive:true,connected:true,isHost:!!isHost,isReady:false,isPoisoned:false,team:'villager',metadata:{}}; room.seats[free]=socket.id}
function assignRoles(room){const enabled=[...room.settings.rolesPool]; const miss=room.settings.maxPlayers - enabled.length; for(let i=0;i<Math.max(0,miss);i++) enabled.push('村民'); const roles=shuffle(enabled).slice(0,room.settings.maxPlayers); const seats=room.seats.map(sid=>room.players[sid]); seats.forEach((p,i)=>{const role=roles[i]; p.role=role; p.alive=true; p.isPoisoned=false; p.team=deriveTeam(role); p.metadata={chosenIdol:null,guardedLast:null,usedSkills:{witchSave:false,witchPoison:false,wwKingRevenge:false}}})}
function setPhase(room,phase){room.state.phase=phase; broadcast(room.roomId)}
function notifyRoles(room){const phase=room.state.phase; Object.values(room.players).forEach(p=>{ if(!p.alive) return; switch(phase){case 'night-guard': if(p.role==='守卫') io.to(p.id).emit('turn',{phase}); break; case 'night-seer': if(p.role==='预言家') io.to(p.id).emit('turn',{phase}); break; case 'night-wolf': if(isWolfTeam(room,p)) io.to(p.id).emit('turn',{phase}); break; case 'night-witch': if(p.role==='女巫') io.to(p.id).emit('turn',{phase}); break; case 'night-wildchild': if(room.state.firstNight && p.role==='野孩子' && p.metadata.chosenIdol==null) io.to(p.id).emit('turn',{phase}); break; case 'dawn': resolveNight(room); break; case 'day-discuss': io.to(room.roomId).emit('turn',{phase}); break; case 'day-vote': io.to(room.roomId).emit('turn',{phase}); break; case 'over': io.to(room.roomId).emit('turn',{phase}); Object.values(room.players).forEach(pp=>{io.to(pp.id).emit('revealRole',{role:pp.role,team:pp.team,seat:pp.seat})}); break; } })}
function tryAdvanceNight(room){const ph=room.state.phase; if(ph==='night-guard'){ if(room.state.pending.guardTarget!=null){ setPhase(room,'night-seer'); notifyRoles(room) } }
 else if(ph==='night-seer'){ if(room.state.pending.seerTarget!=null){ setPhase(room,'night-wolf'); notifyRoles(room) } }
 else if(ph==='night-wolf'){ if(room.state.pending.wolfTarget!=null){ setPhase(room,'night-witch'); notifyRoles(room) } }
 else if(ph==='night-witch'){ const decidedSave = room.state.pending.witchSave !== null; if(decidedSave){ if(room.state.firstNight){ setPhase(room,'night-wildchild'); } else { setPhase(room,'dawn'); } notifyRoles(room) } }
 else if(ph==='night-wildchild'){ const chosen = Object.values(room.players).find(p=>p.role==='野孩子')?.metadata?.chosenIdol!=null; if(chosen){ setPhase(room,'dawn'); notifyRoles(room) } }
}
function recalcTeamsAfterIdolDeath(room){Object.values(room.players).forEach(p=>{ if(p.alive && p.role==='野孩子' && p.metadata?.chosenIdol!=null){ const idol=findBySeat(room,p.metadata.chosenIdol); if(!idol || !idol.alive){ p.metadata.convertedToWolf=true; p.team='wolf'; log(room,`野孩子转阵营 座位${p.seat}`) } } })}
function kill(room, player, {reason}){ if(!player.alive) return; player.alive=false; log(room,`死亡 座位${player.seat} 原因:${reason}`) }
function checkWin(room){const alive=listAlive(room); const wolves=alive.filter(p=>isWolfTeam(room,p)); const good=alive.filter(p=>!isWolfTeam(room,p)); if(wolves.length===0) return 'villager'; if(wolves.length>=good.length) return 'wolf'; return null }
function resolveNight(room){const guardSeat=room.state.pending.guardTarget; const wolfSeat=room.state.pending.wolfTarget; const save=room.state.pending.witchSave===true; const poisonSeat=room.state.pending.witchPoisonTarget; let died=[]; if(wolfSeat!=null){ const victim=findBySeat(room,wolfSeat); const guarded=guardSeat===wolfSeat; if(victim&&victim.alive){ if(!guarded){ if(save){ } else { if(victim) died.push({player:victim,reason:'wolf'}) } } } }
 if(poisonSeat!=null){ const t=findBySeat(room,poisonSeat); if(t&&t.alive){ t.isPoisoned=true; died.push({player:t,reason:'poison'}) } }
 died.forEach(d=>kill(room,d.player,{reason:d.reason})); recalcTeamsAfterIdolDeath(room); resolveDeathsAndCheck(room,{after:'night'}) }
function resolveDeathsAndCheck(room,{after}){const deaths=Object.values(room.players).filter(p=>!p.alive && !p.metadata?.deathResolved); if(deaths.length===0) return proceed(room,after); deaths.forEach(p=>p.metadata.deathResolved=true); const wwk=deaths.find(p=>p.role==='白狼王'); if(wwk && !wwk.metadata.usedSkills?.wwKingRevenge){ io.to(wwk.id).emit('ask:wwKingRevenge',{}); setTimeout(()=>{const seat=room.state.pending.wwKingRevengeTarget; if(seat!=null){const t=findBySeat(room,seat); if(t&&t.alive){ kill(room,t,{reason:'wwk'}); wwk.metadata.usedSkills=wwk.metadata.usedSkills||{}; wwk.metadata.usedSkills.wwKingRevenge=true; }} room.state.pending.wwKingRevengeTarget=null; resolveDeathsAndCheck(room,{after})},8000); return }
 const hunter=deaths.find(p=>p.role==='猎人'); if(hunter && !hunter.isPoisoned){ io.to(hunter.id).emit('ask:hunterShoot',{}); setTimeout(()=>{const seat=room.state.pending.hunterShotTarget; if(seat!=null){const t=findBySeat(room,seat); if(t&&t.alive){ kill(room,t,{reason:'hunter'}) }} room.state.pending.hunterShotTarget=null; resolveDeathsAndCheck(room,{after})},8000); return }
 proceed(room,after) }
function proceed(room,after){const winner=checkWin(room); if(winner){ setPhase(room,'over'); io.to(room.roomId).emit('game:over',{winner}); broadcast(room.roomId); return } if(after==='night'){ setPhase(room,'day-discuss'); room.state.firstNight=false; room.state.pending.guardTarget=null; room.state.pending.seerTarget=null; room.state.pending.wolfTarget=null; room.state.pending.witchSave=null; room.state.pending.witchPoisonTarget=null; broadcast(room.roomId) } else if(after==='day-vote'){ room.state.day+=1; setPhase(room,'night-guard'); notifyRoles(room) } else { setPhase(room,'day-discuss') }}

const PORT = process.env.PORT || 3000;
server.listen(PORT, ()=>console.log('Werewolf 7P server listening on', PORT));
