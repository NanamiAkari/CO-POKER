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

test('each deciding hand restarts the right cue and summaries do not play music', async () => {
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
  const base = settlement();
  const lost = { ...base, successCount: 1, failureCount: 2, result: { ...base.result, success: false }, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] };
  c.receive(lost); await flush();
  assert.equal(c.view.presentation.value, 'summary');
  assert.equal(c.view.matchPointCue.value, 'lose');
  assert.deepEqual(plays, [], 'the settlement that reaches match point stays quiet');
  const next = { ...lost, phase: 'ROUND_1_COINS', result: null, finalHands: [], comparisonSkip: false, comparisonSkipVotes: [], communityCards: [], players: lost.players.map(player => ({ ...player, currentCoin: null })) };
  c.receive(next); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose'], 'the loss-point hand starts its cue');
  c.view.state.phase = 'ROUND_2_COINS';
  c.receive(next); await flush(); await c.advance(1700);
  assert.deepEqual(plays, ['lose', 'lose'], 'every later deciding hand restarts it from the beginning');
  const tie = { ...base, phase: 'SETTLEMENT', successCount: 2, failureCount: 2, result: { ...base.result, success: true }, comparisonSkip: true, comparisonSkipVotes: ['A', 'B', 'C', 'D'] };
  c.receive(tie); await flush();
  assert.equal(c.view.matchPointCue.value, 'tie');
  assert.equal(players.lose.playing, false, 'a non-final summary stops the previous deciding hand');
  assert.deepEqual(plays, ['lose', 'lose'], 'a win to 2-2 still does not start a cue at the summary');
  c.view.state.phase = 'ROUND_2_COINS';
  c.receive({ ...next, successCount: 2, failureCount: 2 }); await flush(); await c.advance(1700);
  assert.deepEqual(plays.slice(-1), ['tie'], 'the tied deciding hand starts the tie cue when dealt');
  assert.equal(players.win.playing, false);
  assert.equal(players.lose.playing, false);
  c.view.prefs.sound = false; await flush();
  assert.equal(players.tie.playing, false, 'master mute cuts the current cue');
  c.view.prefs.sound = true; await flush();
  assert.equal(players.tie.playing, true, 'unmuting during a deciding hand recovers its cue');
  const liveHand = { ...next, phase:'ROUND_2_COINS', successCount:2, failureCount:1, roundId:2 };
  c.receive(liveHand, {type:'ROOM_RESUMED'}); await flush();
  assert.equal(players.tie.playing, false);
  assert.equal(players.win.playing, true, 'a resumed hand uses the current score');
  const count = plays.length;
  c.receive(liveHand); await flush();
  assert.equal(plays.length, count, 'normal snapshots do not restart the song');
  c.receive({ ...tie, roundId:4 }, {type:'ROOM_RESUMED'}); await flush();
  assert.equal(c.view.presentation.value, 'summary');
  assert.equal(players.win.playing, false);
  c.view.prefs.sound = false; await flush();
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

test('best five starts on the viewer, survives other players readying up and closes on the next deal',async()=>{
  const c=await client({playerId:'D'}), v=c.view;
  const result={...settlement(),roundId:4,lastHandId:4,comparisonSkip:true};
  c.receive(result);await flush();
  assert.equal(v.summaryEntry.value.playerId,'D');
  assert.equal(v.summaryIndex.value,3);
  v.openPanel('best');v.summaryIndex.value=2;
  c.receive({...result,rematchConfirmed:['B']});await flush();
  assert.equal(v.panel.value,'best');
  assert.equal(v.summaryEntry.value.playerId,'C');
  assert.deepEqual(c.sent.map(m=>m.type),['JOIN_ROOM']);
  c.receive({...result,phase:'ROUND_1_COINS',roundId:5,result:null,finalHands:[],communityCards:[],comparisonSkip:false});
  await flush();await c.advance(1600);
  assert.equal(v.panel.value,null);
  assert.equal(v.pairSummary.value,false);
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
  v.extras.replay();v.extras.seeGuesses=true;
  c.receive({...result,rematchConfirmed:['B']});await flush();
  assert.equal(v.panel.value,'replay');
  assert.equal(v.extras.stats[0].total,1);
  const restored=await client({sessionStorage});
  restored.receive(result,{type:'ROOM_RESUMED'});await flush();
  assert.equal(restored.view.extras.stats[0].total,1);
  assert.equal(restored.view.extras.rows.length,1);
  const next={...result,phase:'ROUND_1_COINS',roundId:5,result:null,finalHands:[],communityCards:[],comparisonSkip:false};
  c.receive(next);await flush();await c.advance(1600);
  assert.equal(v.panel.value,null);
  assert.equal(v.canOpenSeatActions.value,true);
  v.extras.replay();
  assert.deepEqual(c.sent.at(-1),{type:'GET_LAST_HAND',roomId:'ABC123'});
  assert.equal(v.pending.value,false);
  c.receive(undefined,{type:'LAST_HAND',roomId:'OTHER',hand:result});
  c.receive(undefined,{type:'LAST_HAND',roomId:'ABC123',hand:{...result,roundId:8}});
  assert.equal(v.extras.hand,null);
  c.receive(undefined,{type:'LAST_HAND',roomId:'ABC123',hand:result});
  assert.equal(v.state.roundId,5);
  assert.equal(v.extras.rows.length,1);
  assert.equal(v.extras.snapshot.board.filter(Boolean).length,0);
  v.extras.selectStage(4);
  assert.equal(v.extras.snapshot.players.length,4);
  c.receive({...result,roundId:8,lastHandId:8});await flush();
  assert.equal(v.panel.value,null);
  assert.equal(v.extras.rows.length,0);
  assert.equal(v.extras.stats[0].total,1);
  assert.equal(v.extras.stats[0].count,0);
  v.resetRoom();
  assert.equal(data.has('poker.guessBook.v1'),false);
  assert.deepEqual(c.errors,[]);
});
