const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Vue = require('vue');

const script = fs.readFileSync(path.join(__dirname, '../public/game-client.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };

function settlement(count=4) {
  const cards = [{rank:14,suit:'s'},{rank:13,suit:'h'},{rank:11,suit:'d'},{rank:9,suit:'c'},{rank:7,suit:'s'}];
  const finalHands = ['A','B','C','D','E','F','G','H'].slice(0,count).map((playerId, index) => ({
    playerId, coin:count-index, holeCards:cards.slice(0,2),
    hand:{category:0,categoryName:'高牌',tiebreak:[14,13,11,9,7],cards}
  }));
  return {
    roomId:'ABC123',phase:'SETTLEMENT',hostId:'A',successCount:1,failureCount:0,
    players:finalHands.map(entry=>({id:entry.playerId,currentCoin:entry.coin,coinHistory:[entry.coin,entry.coin,entry.coin,entry.coin]})),
    spectators:[],ownHoleCards:cards.slice(0,2),communityCards:cards,finalHands,
    comparisonSkip:false,comparisonSkipVotes:[],rematchConfirmed:[],
    result:{success:true,comparisons:finalHands.slice(0,-1).map((entry,i)=>({
      higherCoin:entry.coin,lowerCoin:finalHands[i+1].coin,higherPlayerId:entry.playerId,lowerPlayerId:finalHands[i+1].playerId,comparison:0,passed:true
    }))}
  };
}

async function client(options = {}) {
  let view, socket, now = 0, nextId = 0;
  const timers = new Map(), sent = [], errors = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = 1; }
    send(raw) { sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
  }
  const setTimeout = (fn, ms) => { const id = ++nextId; timers.set(id, {at:now+ms,fn}); return id; };
  const clearTimeout = id => timers.delete(id);
  vm.runInNewContext(script, {
    Vue:{...Vue,onMounted(){},onBeforeUnmount(){},createApp(options){
      view = options.setup();
      return {component(){},config:{},mount(){}};
    }},
    window:{sessionStorage:options.sessionStorage,RoundTools:require('../public/round-tools'),RoundPanels:require('../public/round-panels'),TabletopArt:{},RoomChat:require('../public/room-chat'),TomatoInteractions:require('../public/tomato-interactions'),TomatoSound:require('../public/tomato-sound'),PlayerMarks:require('../public/player-marks'),MatchPointMusic:options.MatchPointMusic||require('../public/match-point-music'),matchMedia:()=>({matches:false})},
    document:{querySelectorAll:()=>[],querySelector:()=>null},
    location:{protocol:'http:',host:'localhost'},WebSocket:FakeWebSocket,
    localStorage:{getItem:()=>null,setItem(){}},setTimeout,clearTimeout,
    console:{error:error=>errors.push(error)}
  });
  const receive = (snapshot, extra = {}) => socket.onmessage({data:JSON.stringify({type:'ROOM_STATE',state:snapshot,...extra})});
  async function advance(ms) {
    const target = now+ms;
    for(let guard=0;guard<1000;guard++) {
      const first=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!first||first[1].at>target)break;
      timers.delete(first[0]);now=first[1].at;first[1].fn();await flush();
    }
    now=target;await flush();
  }
  async function until(condition) {
    for(let guard=0;guard<100&&!condition();guard++) {
      const first=[...timers.values()].sort((a,b)=>a.at-b.at)[0];
      assert.ok(first,'presentation should have a pending timer');
      await advance(first.at-now);
    }
    assert.ok(condition(),'presentation should reach the requested stage');
    assert.deepEqual(errors,[]);
  }
  view.name.value=options.playerId||'A';view.joinCode.value='ABC123';view.joinRoom();socket.onopen();
  receive({...settlement(),phase:'WAITING',result:null,finalHands:[],successCount:0});await flush();
  return {view,receive,advance,until,sent,now:()=>now,errors, socket:()=>socket};
}

test('live four-player skip votes show 0→1→2→3→4 during playback and skip all remaining comparisons', async () => {
  const c=await client(), round=settlement(), counts=[];
  const stop=Vue.watch(()=>c.view.state.comparisonSkipVotes.length,count=>counts.push(count),{flush:'sync'});
  c.receive(round);await flush();
  await c.until(()=>c.view.presentation.value==='compare');
  assert.equal(c.view.compareIndex.value,0);
  assert.equal(c.view.showSkipComparison.value,true);
  assert.equal(c.view.canSkipComparison.value,true);
  c.view.requestComparisonSkip();
  assert.equal(c.sent.at(-1).type,'SKIP_COMPARISON');
  assert.equal(c.view.pending.value,true);
  const at=c.now();
  for(let count=1;count<=4;count++) {
    c.receive({...round,comparisonSkipVotes:['A','B','C','D'].slice(0,count),comparisonSkip:count===4});
    assert.equal(c.view.state.comparisonSkipVotes.length,count,'vote count updates synchronously on each WebSocket message');
    assert.equal(c.view.pending.value,false,'own vote acknowledgement releases the pending operation immediately');
    assert.equal(c.view.hasSkippedComparison.value,true);
    assert.equal(c.view.canSkipComparison.value,false);
    if(count<4)assert.equal(c.view.presentation.value,'compare');
  }
  await flush();
  assert.equal(c.now(),at,'unanimous votes finish comparison playback without another animation timer');
  assert.equal(c.view.presentation.value,'summary');
  assert.equal(c.view.completedComparisonCount.value,3);
  assert.equal(c.view.busy.value,false);
  assert.equal(c.view.showSkipComparison.value,false);
  assert.deepEqual(counts,[1,2,3,4],'queued snapshots must never roll live vote progress backwards');
  stop();
  c.view.showFinalTable();assert.equal(c.view.displayedSuccessCount.value,1);
  c.view.showSettlementSummary();assert.equal(c.view.displayedSuccessCount.value,1);
  await c.advance(10000);assert.equal(c.view.notice.value,'','acknowledged vote must not later report a timeout');
  assert.deepEqual(c.errors,[]);
});

test('unanimous votes during hand selection jump straight to the summary and cannot leak into the next round', async () => {
  const c=await client(), round=settlement(), selected=[];
  const stop=Vue.watch(()=>[c.view.presentation.value,c.view.revealIndex.value],([stage,index])=>{
    if(stage==='select'&&!selected.includes(index))selected.push(index);
  },{flush:'sync'});
  c.receive(round);await flush();await c.advance(1450);
  assert.equal(c.view.presentation.value,'select');assert.equal(c.view.selectionLit.value,true);
  assert.equal(c.view.showSkipComparison.value,true);
  c.view.requestComparisonSkip();
  const at=c.now();
  const voted={...round,comparisonSkip:true,comparisonSkipVotes:['A','B','C','D']};
  c.receive(voted);await flush();
  assert.equal(c.view.pending.value,false);assert.equal(c.view.state.comparisonSkipVotes.length,4);
  assert.equal(c.now(),at,'unanimous skip must not schedule another selection timer');
  assert.equal(c.view.presentation.value,'summary');
  assert.equal(c.view.completedComparisonCount.value,3);
  assert.equal(c.view.busy.value,false);
  assert.deepEqual(selected,[0],'the remaining hand-selection sequence is abandoned');
  stop();

  const next={...round,phase:'ROUND_1_COINS',result:null,finalHands:[],comparisonSkip:false,comparisonSkipVotes:[],communityCards:[],players:round.players.map(p=>({...p,currentCoin:null}))};
  c.receive(next);await flush();await c.advance(1600);
  assert.equal(c.view.presentation.value,'idle');
  c.receive(voted);await flush();
  assert.equal(c.view.state.phase,'ROUND_1_COINS','a late vote from the previous result cannot restore its settlement');
  assert.equal(c.view.state.comparisonSkip,false);assert.equal(c.view.state.comparisonSkipVotes.length,0);
  c.receive({...round,successCount:2});await flush();
  assert.equal(c.view.presentation.value,'hold');
  assert.equal(c.view.state.comparisonSkip,false);assert.equal(c.view.state.comparisonSkipVotes.length,0);
});

test('all-player skip also interrupts the gap between comparisons', async () => {
  const c=await client(), round=settlement();c.receive(round);await flush();
  await c.until(()=>c.view.presentation.value==='gap'&&c.view.completedComparisonCount.value===1);
  const at=c.now();
  assert.equal(c.view.showSkipComparison.value,true);
  c.receive({...round,comparisonSkip:true,comparisonSkipVotes:['A','B','C','D']});await flush();
  assert.equal(c.now(),at);assert.equal(c.view.presentation.value,'summary');
  assert.equal(c.view.completedComparisonCount.value,3);
  c.view.role.value='SPECTATOR';c.view.presentation.value='compare';
  assert.equal(c.view.showSkipComparison.value,false);assert.equal(c.view.canSkipComparison.value,false);
  const sent=c.sent.length;c.view.requestComparisonSkip();assert.equal(c.sent.length,sent);
});

test('reviewing the final table preserves the visible failure total', async () => {
  const c=await client();
  Object.assign(c.view.state,{result:{success:false,comparisons:[]},successCount:1,failureCount:2});
  c.view.presentation.value='summary';
  assert.equal(c.view.displayedSuccessCount.value,1);assert.equal(c.view.displayedFailureCount.value,2);
  c.view.showFinalTable();
  assert.equal(c.view.displayedSuccessCount.value,1);assert.equal(c.view.displayedFailureCount.value,2);
  c.view.showSettlementSummary();assert.equal(c.view.displayedFailureCount.value,2);
});

test('clicking one coin locks only that coin and releases it on the server confirmation', async () => {
  const c=await client();
  Object.assign(c.view.state,{phase:'ROUND_1_COINS',players:[{id:'A',currentCoin:null},{id:'B',currentCoin:null}]});
  c.view.inRoom.value=true;c.view.connected.value=true;
  assert.equal(c.view.canTakeCoin.value,true);
  c.view.takeCoin(1);
  assert.equal(c.view.coinLocked(1),true);
  assert.equal(c.view.coinLocked(2),false,'other coins stay clickable while coin 1 awaits confirmation');
  assert.equal(c.view.pending.value,false,'coin moves no longer hold the global pending lock');
  assert.equal(c.view.busy.value,false,'a normal coin flight does not freeze the table');
  assert.equal(c.view.canAct.value,true);
  const sentBefore=c.sent.length;
  c.view.takeCoin(2);
  assert.equal(c.sent.length,sentBefore,'one player cannot queue a second move until the first is confirmed');
  const round={roomId:'ABC123',phase:'ROUND_1_COINS',players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}],options:{seriesLength:3}};
  c.receive(round,{coinAction:{type:'MOVE',coin:1,fromPlayerId:null,toPlayerId:'A'}});
  await flush();
  assert.equal(c.view.coinLocked(1),false,'the server confirmation releases coin 1');
  assert.equal(c.view.myCoin.value,1);
  c.view.takeCoin(2);
  assert.equal(c.sent.length,sentBefore,'already holding a coin blocks taking another public coin');
  c.view.returnCoin(1);
  assert.equal(c.view.coinLocked(1),true,'returning locks only the returned coin');
  assert.equal(c.sent.length,sentBefore+1);
  assert.deepEqual(c.errors,[]);
});

test('match-point music keeps playing across settlement, continues matching cues on the next hand, and restarts after stopping', async () => {
  const plays = [];
  const Music = require('../public/match-point-music');
  const players = {};
  const stub = {
    create(options) {
      const key = options.src.includes('win-') ? 'win' : options.src.includes('lose-') ? 'lose' : 'tie';
      const player = {
        playing: false,
        play() { this.playing = true; plays.push(key); return true; },
        stop() { this.playing = false; },
        reset() { this.playing = false; },
        preload() { return true; },
        refreshVolume() {}
      };
      players[key] = player;
      return player;
    },
    matchPointCue: Music.matchPointCue
  };
  const c = await client({ MatchPointMusic: stub });
  c.view.prefs.sound = true;
  const base = { ...settlement(), options: { seriesLength: 4 } };
  // 1-2 -> 1-3 reaches loss match point at settlement: stays quiet until next hand.
  const lost = { ...base, roundId: 4, successCount: 1, failureCount: 3, result: { ...base.result, success: false }, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] };
  c.receive(lost); await flush();
  assert.equal(c.view.presentation.value, 'summary');
  assert.equal(c.view.matchPointCue.value, 'lose');
  assert.deepEqual(plays, [], 'the settlement that first reaches match point stays quiet until the next hand');
  const next = { ...lost, phase: 'ROUND_1_COINS', roundId: 5, result: null, finalHands: [], comparisonSkip: false, comparisonSkipVotes: [], communityCards: [], players: lost.players.map(player => ({ ...player, currentCoin: null })) };
  c.receive(next); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose'], 'the loss-point hand starts its cue when dealt');
  assert.equal(players.lose.playing, true);
  // Hand ends 2-3 (still loss match point): settlement keeps the running cue playing.
  const settledAgain = { ...base, roundId: 8, phase: 'SETTLEMENT', successCount: 2, failureCount: 3, result: { ...base.result, success: true }, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] };
  c.receive(settledAgain); await flush();
  assert.equal(c.view.presentation.value, 'summary');
  assert.equal(players.lose.playing, true, 'settlement keeps the running track playing');
  // Next hand at 2-3 still matches the loss cue: continues seamlessly without restarting.
  c.receive({ ...next, roundId: 9, successCount: 2, failureCount: 3 }); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose'], 'a consecutive hand matching the same cue continues seamlessly without restarting');
  assert.equal(players.lose.playing, true);
  // Hand ends 3-3 (tied match point): settlement still keeps the previous cue playing until next hand.
  const tie = { ...base, roundId: 12, phase: 'SETTLEMENT', successCount: 3, failureCount: 3, result: { ...base.result, success: true }, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] };
  c.receive(tie); await flush();
  assert.equal(c.view.matchPointCue.value, 'tie');
  assert.equal(players.lose.playing, true, 'settlement keeps the current cue playing until the next deal');
  assert.deepEqual(plays, ['lose'], 'reaching 3-3 does not switch cues during settlement');
  // Starting the next hand evaluates 3-3 and switches to the tie track from the beginning.
  c.receive({ ...next, roundId: 13, successCount: 3, failureCount: 3 }); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose', 'tie'], 'the tied deciding hand switches to the tie cue when dealt');
  assert.equal(players.win.playing, false);
  assert.equal(players.lose.playing, false);
  assert.equal(players.tie.playing, true);
  // GAME_OVER settlement keeps playing; rematch at 0-0 stops the cue; reaching 3-3 rounds later restarts from 0:00.
  c.receive({ ...base, roundId: 16, phase: 'GAME_OVER', successCount: 4, failureCount: 3, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] }); await flush();
  assert.equal(players.tie.playing, true, 'GAME_OVER settlement still keeps playing until rematch');
  c.receive({ ...next, roundId: 17, successCount: 0, failureCount: 0 }); await flush(); await c.advance(1700);
  assert.equal(players.tie.playing, false, 'a non-match-point next hand stops the cue');
  c.view.state.phase = 'SETTLEMENT';
  c.receive({ ...next, roundId: 21, successCount: 3, failureCount: 3 }); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose', 'tie', 'tie'], 'playing the same track again after it stopped restarts from the beginning');
  // Master mute cuts the current cue; unmuting during a deciding hand recovers it.
  c.view.prefs.sound = false; await flush();
  assert.equal(players.tie.playing, false, 'master mute cuts the current cue');
  c.view.prefs.sound = true; await flush();
  assert.equal(players.tie.playing, true, 'unmuting during a deciding hand recovers its cue');
  const liveHand = { ...next, phase:'ROUND_2_COINS', successCount:3, failureCount:1, roundId:22 };
  c.receive(liveHand, {type:'ROOM_RESUMED'}); await flush();
  assert.equal(players.tie.playing, false);
  assert.equal(players.win.playing, true, 'a resumed hand uses the current score');
  const count = plays.length;
  c.receive(liveHand); await flush();
  assert.equal(plays.length, count, 'normal snapshots do not restart the song');
  // Restoring a quiet settlement does not start a track on unmute.
  c.view.prefs.sound = false; await flush();
  c.receive({ ...tie, roundId:24 }, {type:'ROOM_RESUMED'}); await flush();
  assert.equal(c.view.presentation.value, 'summary');
  assert.equal(players.win.playing, false);
  c.view.prefs.sound = true; await flush();
  assert.equal(plays.length, count, 'unmuting a restored summary stays silent');
  assert.deepEqual(c.errors, []);
});

test('the eight-seat standard reveal finishes in 29.5 seconds and can be skipped locally without a vote',async()=>{
  const c=await client();
  const round={...settlement(8),roundId:4};
  c.receive(round);await flush();
  assert.equal(c.view.prefs.pace,'standard');
  await c.until(()=>c.view.presentation.value==='summary');
  assert.equal(c.now(),29500);
  for(const [pace,duration] of [['fast',15250],['relaxed',48500]]){
    const alternative=await client();
    alternative.view.prefs.pace=pace;
    alternative.receive(round);await flush();
    await alternative.until(()=>alternative.view.presentation.value==='summary');
    assert.equal(alternative.now(),duration);
  }
  for (const role of ['PLAYER','SPECTATOR']) {
    const other=await client();
    other.view.role.value=role;
    other.receive(round);await flush();await other.advance(900);
    assert.equal(other.view.presentation.value,'select');
    other.view.skipForMe();await flush();
    assert.equal(other.view.presentation.value,'summary');
    assert.equal(other.view.completedComparisonCount.value,7);
    assert.equal(other.view.busy.value,false);
    assert.equal(other.sent.filter(m=>m.type==='SKIP_COMPARISON').length,0);
    other.receive({...round,comparisonSkipVotes:['B']});await flush();
    assert.equal(other.view.presentation.value,'summary');
    assert.deepEqual(other.errors,[]);
  }
});

test('readiness is announced once after each actual deal and moves carry its round id',async()=>{
  const c=await client();
  const s=settlement();
  const deal={...s,phase:'ROUND_1_COINS',roundId:1,players:s.players.map(p=>({...p,currentCoin:null})),
    result:null,communityCards:[],finalHands:[]};
  const ready=()=>c.sent.filter(m=>m.type==='ROUND_READY').map(m=>m.roundId);
  c.receive(deal,{type:'GAME_STARTED',resumeToken:'seat'});await flush();
  await c.advance(1599);assert.deepEqual(ready(),[]);assert.equal(c.view.canAct.value,false);
  await c.advance(1);assert.deepEqual(ready(),[1]);assert.equal(c.view.canAct.value,true);
  c.receive(deal);await flush();
  c.view.takeCoin(2);
  assert.deepEqual(c.sent.at(-1),{type:'MOVE_COIN',roomId:'ABC123',coin:2,roundId:1});
  c.receive({...deal,roundId:2,phase:'ROUND_2_COINS',communityCards:s.communityCards.slice(0,3)});
  await flush();await c.advance(1449);assert.deepEqual(ready(),[1]);
  await c.advance(1);assert.deepEqual(ready(),[1,2]);
  assert.deepEqual(c.errors,[]);
});

test('automatic reconnect cancels obsolete animation timers and restores the live hand',async()=>{
  const c=await client();
  const deal={...settlement(),phase:'ROUND_1_COINS',roundId:1,result:null,communityCards:[],finalHands:[]};
  c.receive(deal,{type:'GAME_STARTED',resumeToken:'private'});await flush();
  const old=c.socket();old.close();old.onclose();await flush();
  assert.equal(c.view.reconnecting.value,true);
  await c.advance(500);
  assert.notEqual(c.socket(),old);
  c.socket().onopen();
  assert.deepEqual(c.sent.at(-1),{type:'RESUME_ROOM',roomId:'ABC123',playerId:'A',resumeToken:'private'});
  c.receive({...deal,roundId:2,phase:'ROUND_2_COINS'},{type:'ROOM_RESUMED'});await flush();
  assert.equal(c.view.reconnecting.value,false);assert.equal(c.view.canAct.value,true);
  await c.advance(5000);
  assert.deepEqual(c.sent.filter(m=>m.type==='ROUND_READY').map(m=>m.roundId),[2]);
  assert.equal(c.view.state.phase,'ROUND_2_COINS');assert.deepEqual(c.errors,[]);
});

test('summary best-five tabs start on the viewer, survive other players readying up and reset on the next deal',async()=>{
  const c=await client({playerId:'D'}), v=c.view;
  const result={...settlement(),roundId:4,lastHandId:4,comparisonSkip:true};
  c.receive(result);await flush();
  assert.equal(v.summaryEntry.value.playerId,'D');
  assert.equal(v.summaryIndex.value,3);
  v.summaryIndex.value=2;
  c.receive({...result,rematchConfirmed:['B']});await flush();
  assert.equal(v.summaryEntry.value.playerId,'C');
  assert.deepEqual(c.sent.map(m=>m.type),['JOIN_ROOM']);
  c.receive({...result,phase:'ROUND_1_COINS',roundId:5,result:null,finalHands:[],communityCards:[],comparisonSkip:false});
  await flush();await c.advance(1600);
  assert.equal(v.summaryIndex.value,0);
  assert.equal(v.panel.value,null);
  assert.deepEqual(c.errors,[]);
});

test('guess scoring is private, frozen at reveal, idempotent across resume and scoped to one deal',async()=>{
  const data=new Map();
  const sessionStorage={getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
  const c=await client({sessionStorage}), v=c.view;
  const result={...settlement(),roundId:4,lastHandId:4,comparisonSkip:true};
  v.openMark('B');
  v.markDraft.category='高牌';v.toggleMarkCard({rank:14,suit:'s'});v.saveMark();
  v.openMark('C');v.markDraft.category='两对';
  c.receive(result);
  assert.equal(v.panel.value,null);
  assert.equal(v.canOpenSeatActions.value,false);
  await flush();
  assert.equal(v.extras.rows.length,1);
  assert.equal(v.extras.stats[0].rate,'100%');
  assert.equal(v.extras.stats[1].count,1);
  assert.equal(v.markFor('B'),null);
  assert.deepEqual(c.sent.map(m=>m.type),['JOIN_ROOM']);
  v.extras.replay();v.extras.openGuesses();
  c.receive({...result,rematchConfirmed:['B']});await flush();
  assert.equal(v.extras.replaying,true);
  assert.equal(v.panel.value,'guesses');
  assert.equal(v.extras.stats[0].total,1);
  const restored=await client({sessionStorage});
  restored.receive(result,{type:'ROOM_RESUMED'});await flush();
  assert.equal(restored.view.extras.stats[0].total,1);
  assert.equal(restored.view.extras.rows.length,1);
  const next={...result,phase:'ROUND_1_COINS',roundId:5,result:null,finalHands:[],communityCards:[],comparisonSkip:false};
  c.receive(next);await flush();await c.advance(1600);
  assert.equal(v.panel.value,null);
  assert.equal(v.extras.replaying,false);
  assert.equal(v.canOpenSeatActions.value,true);
  v.extras.replay();
  assert.equal(v.extras.replaying,true);
  assert.deepEqual(c.sent.at(-1),{type:'GET_LAST_HAND',roomId:'ABC123'});
  assert.equal(v.pending.value,false);
  c.receive(undefined,{type:'LAST_HAND',roomId:'OTHER',hand:result});
  c.receive(undefined,{type:'LAST_HAND',roomId:'ABC123',hand:{...result,roundId:8}});
  assert.equal(v.extras.hand,null);
  c.receive(undefined,{type:'LAST_HAND',roomId:'ABC123',hand:result});
  assert.equal(v.state.roundId,5);
  assert.equal(v.extras.rows.length,1);
  assert.equal(v.extras.tableView.self.id,'A');
  assert.equal(v.extras.tableView.opponents.length,3);
  assert.equal(v.extras.snapshot.board.filter(Boolean).length,0);
  v.extras.selectStage(4);
  assert.equal(v.extras.snapshot.players.length,4);
  c.receive({...result,roundId:8,lastHandId:8});await flush();
  assert.equal(v.panel.value,null);
  assert.equal(v.extras.replaying,false);
  assert.equal(v.extras.rows.length,0);
  assert.equal(v.extras.stats[0].total,1);
  assert.equal(v.extras.stats[0].count,0);
  v.resetRoom();
  assert.equal(data.has('poker.guessBook.v1'),false);
  assert.deepEqual(c.errors,[]);
});
