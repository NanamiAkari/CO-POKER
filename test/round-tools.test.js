const test = require('node:test');
const assert = require('node:assert/strict');
const Tools = require('../public/round-tools');
const { findBestHand, compareHands } = require('../src/poker');
const qrcode = require('qrcode-generator');

test('invitation links isolate the table and role from credentials, fragments, names and other URL state', () => {
  for (const role of ['SPECTATOR','PLAYER']) {
    const href = Tools.invitation('https://me:private@poker.test:8443/game/?token=secret&name=A#foo', 'BADA55', role);
    assert.equal(href, 'https://poker.test:8443/game/?room=BADA55&role=' + role);
    assert.deepEqual(Tools.readInvitation(href), {roomId:'BADA55',role});
    assert.match(Tools.qrImage(href,qrcode), /^data:image\/gif;base64,/);
  }
  const base = 'http://127.0.0.1:3000/';
  assert.deepEqual(Tools.readInvitation(base+'?room=abc123'), {roomId:'ABC123',role:'PLAYER'});
  for (const query of ['','?room=ABCD12&role=HOST','?room=ZZZZZZ','?room=AABB1','?room=ABC1234']) {
    assert.equal(Tools.readInvitation(base+query),null);
  }
  assert.equal(Tools.invitation(base,'ABCD12',''), '');
  assert.equal(Tools.qrImage(base,null), '');
});

test('guided practice agrees with the real evaluator and highlights only the two deciding kickers', () => {
  const streets = [0,0,0,3,4,5];
  for (const [step,n] of streets.entries()) {
    const model = Tools.practice(step,1);
    assert.equal(model.board.filter(Boolean).length,n);
    assert.equal(model.partner.filter(Boolean).length,step === 5 ? 2 : 0);
  }
  for (const coin of [1,2]) {
    const {board,detail} = Tools.practice(6,coin);
    assert.equal(detail.passed,coin === 2);
    for (const entry of [detail.left,detail.right]) {
      const best = findBestHand(entry.holeCards,board);
      assert.equal(compareHands(best,entry.hand),0);
      assert.equal(entry.hand.categoryName,best.categoryName);
    }
    assert.equal(compareHands(detail.left.hand,detail.right.hand) <= 0,detail.passed);
    const keys = detail.sides.flatMap(side => side.cards.filter(c => c.decisive).map(c => c.rankLabel));
    assert.deepEqual(keys.sort(),['10','J']);
  }
});

const ace = {rank:14,suit:'d'}, black = {joker:'black'}, five = {rank:5,suit:'s'};
const hand = {
  roundId:4, communityCards:Tools.practice(5,2).board,
  players:[{id:'A',coinHistory:[2,2,1,1]},{id:'B',coinHistory:[]}],
  finalHands:[
    {playerId:'A',coin:1,holeCards:[five,ace],hand:{category:0}},
    {playerId:'B',coin:2,holeCards:[black,ace],hand:{category:8,categoryName:'皇家同花顺'}}
  ]
};

test('six stage views preserve seats, private holes, history restrictions and reveal ordering', () => {
  for (const [stage,n] of [0,3,4,5,5,5].entries()) {
    const result = Tools.replayStage(hand,stage,'A',false);
    assert.equal(result.board.filter(Boolean).length,n);
    const self = result.players.find(p=>p.id==='A'), other = result.players.find(p=>p.id==='B');
    assert.deepEqual(self.cards,[five,ace]);
    assert.deepEqual(other.cards,stage<4 ? [null,null] : [black,ace]);
    assert.equal(other.coin,stage<4 ? null : 2);
    assert.equal(self.coin,stage<4 ? hand.players[0].coinHistory[stage] : 1);
    assert.equal(Boolean(self.best),stage>=4);
    if (stage>=4) assert.deepEqual(result.players.map(p=>p.coin),[2,1]);
    const spectator = Tools.replayStage(hand,stage,'reader',true);
    assert.ok(spectator.players.every(p=>p.cards.every(Boolean)));
  }
});

test('the guess book counts exact physical cards independent of order and never counts blank guesses or duplicate hands', () => {
  const mark = {category:'同花顺',cards:[ace,{joker:'black'}]};
  const book = Tools.recordGuesses(null,hand,'A',id => {
    assert.equal(id,'B');
    return mark;
  });
  assert.deepEqual(book.totals,{types:1,typesHit:1,cards:2,cardsHit:2});
  assert.equal(Tools.recordGuesses(book,hand,'A',()=>assert.fail('repeated score')),book);
  mark.cards[0] = {rank:14,suit:'h'};
  assert.equal(book.rows[0].cards[0].card.suit,'d');
  const next = Tools.recordGuesses(book,{...hand,roundId:8},'A',()=>({category:'',cards:[{joker:'red'},ace]}));
  assert.deepEqual(next.totals,{types:1,typesHit:1,cards:4,cardsHit:3});
  const other = Tools.recordGuesses(next,{...hand,roundId:12},'A',()=>({category:'顺子',cards:[]}));
  assert.deepEqual(other.totals,{types:2,typesHit:1,cards:4,cardsHit:3});
  const empty = Tools.recordGuesses(other,{...hand,roundId:16},'A',()=>null);
  assert.deepEqual(empty.rows,[]);
  assert.deepEqual(empty.totals,other.totals);
});

test('guess matches line up with the corresponding cards without changing the original deal',()=>{
  const actual = [five,black,ace];
  const aligned = Tools.alignCards([{card:ace,hit:true},{card:{rank:14,suit:'c'},hit:false}],actual);
  assert.deepEqual(aligned,[{card:ace,hit:true},{card:five,hit:false},{card:black,hit:false}]);
  assert.deepEqual(actual,[five,black,ace]);
});

test('in-table replay view puts each player in their own first-person seat and simulates coin moves',()=>{
  const withMoves = {
    ...hand,
    roundActions: [
      [
        {type:'MOVE',coin:1,toPlayer:'B',fromPlayer:null},
        {type:'MOVE',coin:2,toPlayer:'A',fromPlayer:null},
        {type:'MOVE',coin:1,toPlayer:'A',fromPlayer:'B'},
        {type:'MOVE',coin:2,toPlayer:'B',fromPlayer:null}
      ],
      [], [], []
    ]
  };
  for (const viewer of ['A','B']) {
    const preflop = Tools.replayTableView(withMoves,0,viewer,false);
    assert.equal(preflop.self.id,viewer);
    assert.deepEqual(preflop.opponents.map(p=>p.id),[viewer==='A'?'B':'A']);
    assert.ok(preflop.self.cards.every(Boolean),'viewer always sees own hole cards');
    assert.ok(preflop.opponents[0].cards.every(c=>c===null),'opponents stay face-down before reveal');
    assert.equal(preflop.hasRoundMoves,true);
    const start = Tools.replayTableView(withMoves,0,viewer,false,0);
    assert.deepEqual(start.publicCoins,[1,2]);
    assert.equal(start.self.coin,null);
    const mid = Tools.replayTableView(withMoves,0,viewer,false,3);
    assert.deepEqual(mid.publicCoins,[2]);
    assert.equal(mid.players.find(p=>p.id==='A').coin,1);
    assert.equal(mid.players.find(p=>p.id==='B').coin,null);
    const reveal = Tools.replayTableView(withMoves,4,viewer,false);
    assert.ok(reveal.opponents[0].cards.every(Boolean),'reveal flips opponents face-up');
    assert.ok(reveal.opponents[0].best);
  }
  const watcher = Tools.replayTableView(withMoves,0,'reader',true);
  assert.equal(watcher.self,null);
  assert.equal(watcher.opponents.length,2);
  assert.ok(watcher.opponents.every(p=>p.cards.every(Boolean)));
});
