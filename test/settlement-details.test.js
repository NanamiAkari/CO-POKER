const test = require('node:test');
const assert = require('node:assert/strict');
const { describe } = require('../public/settlement-details');
const { evaluateFiveCards, compareHands } = require('../src/poker');
const c = (rank,suit) => ({rank,suit});
function detail(cardsA,cardsB) {
  const a={playerId:'A',coin:5,hand:evaluateFiveCards(cardsA)}, b={playerId:'B',coin:4,hand:evaluateFiveCards(cardsB)};
  const comparison=compareHands(a.hand,b.hand);
  return describe({higherPlayerId:'A',lowerPlayerId:'B',higherCoin:5,lowerCoin:4,comparison,passed:comparison<=0},[b,a]);
}
test('explains an out-of-order pair vs high-card as failure, using coin rather than hand order',()=>{
  const d=detail([c(13,'s'),c(13,'h'),c(10,'c'),c(8,'d'),c(2,'s')],[c(14,'h'),c(12,'h'),c(9,'c'),c(6,'d'),c(3,'s')]);
  assert.equal(d.verdict,'失败'); assert.equal(d.symbol,'＞'); assert.equal(d.left.coin,5);
  assert.match(d.reason,/一对 ＞ 高牌/); assert.match(d.reason,/5 号比 4 号强/);
});
test('explains kicker decisions and accepts exact ties across different suits',()=>{
  const a=[c(13,'s'),c(13,'h'),c(12,'c'),c(8,'d'),c(2,'s')];
  const b=[c(13,'d'),c(13,'c'),c(14,'c'),c(9,'d'),c(3,'s')];
  const d=detail(a,b); assert.deepEqual(lit(d),[[12],[14]]); assert.equal(d.verdict,'通过');assert.match(d.reason,/第 1 张踢脚牌：Q ＜ A/);
  const tie=detail(a,[c(13,'d'),c(13,'c'),c(12,'h'),c(8,'c'),c(2,'d')]);
  assert.equal(tie.symbol,'=');assert.equal(tie.verdict,'平局通过');assert.match(tie.reason,/完全相同/);
});
test('uses the wheel as five high rather than ace high',()=>{
  const d=detail([c(14,'h'),c(2,'s'),c(3,'d'),c(4,'c'),c(5,'s')],[c(2,'h'),c(3,'s'),c(4,'d'),c(5,'c'),c(6,'s')]);
  assert.equal(d.verdict,'通过');assert.match(d.reason,/最高牌：5 ＜ 6/);
});
test('explains full houses by triple first, then pair',()=>{
  const d=detail([c(8,'s'),c(8,'h'),c(8,'c'),c(12,'d'),c(12,'c')],[c(8,'d'),c(8,'h'),c(8,'c'),c(13,'s'),c(13,'h')]);
  assert.match(d.reason,/对子的点数：Q ＜ K/);
});

function lit(result){
  return result.sides.map(side=>side.cards.filter(item=>item.decisive).map(item=>item.card.rank));
}

test('highlight only the first unequal score, even when it is the fifth card',()=>{
  const cards=(...ranks)=>ranks.map((rank,i)=>c(rank,'shdcs'[i]));
  const left=cards(2,8,4,6,7),right=cards(8,7,4,3,6);
  const outcome=detail(left,right);
  assert.deepEqual(lit(outcome),[[2],[3]]);
  assert.deepEqual(outcome.sides[0].cards.map(item=>item.card.rank),[8,7,6,4,2]);
  assert.deepEqual(left.map(item=>item.rank),[2,8,4,6,7]);
  assert.equal(outcome.passed,true);
  assert.deepEqual(lit(detail(right,left)),[[3],[2]]);
  assert.equal(detail(right,left).passed,false);
  assert.deepEqual(lit(detail(cards(13,13,8,8,14),cards(13,13,9,9,2))),[[8,8],[9,9]]);
  assert.deepEqual(lit(detail(cards(13,13,8,8,8),cards(14,14,8,8,8))),[[13,13],[14,14]]);
  assert.deepEqual(lit(detail(cards(13,13,8,8,8),cards(14,14,7,7,7))),[[8,8,8],[7,7,7]]);
  assert.deepEqual(lit(detail(cards(7,7,7,7,8),cards(7,7,7,7,9))),[[8],[9]]);
  assert.deepEqual(lit(detail(cards(14,2,3,4,5),cards(2,3,4,5,6))),[[5],[6]]);
  const flush=(...ranks)=>ranks.map(rank=>c(rank,'h'));
  assert.deepEqual(lit(detail(flush(5,6,9,11,14),flush(3,6,9,11,14))),[[5],[3]]);
  assert.deepEqual(lit(detail(flush(5,6,7,8,9),flush(6,7,8,9,10))),[[9],[10]]);
});

test('category changes highlight the pattern, exact ties have no singled-out winner and jokers use their resolved rank',()=>{
  const cards=(...ranks)=>ranks.map((rank,i)=>c(rank,'shdcs'[i]));
  assert.deepEqual(lit(detail(cards(13,13,8,3,2),cards(14,10,7,5,4))),[[13,13],[14]]);
  assert.deepEqual(lit(detail(cards(13,13,8,8,2),cards(9,9,9,4,3))),[[13,13,8,8],[9,9,9]]);
  assert.deepEqual(lit(detail(cards(14,2,3,4,5),cards(7,7,7,7,2))),[[5,4,3,2,14],[7,7,7,7]]);
  const tie=detail(cards(2,5,7,7,13),cards(7,7,2,13,5));
  assert.equal(tie.tie,true);assert.equal(tie.passed,true);
  assert.deepEqual(lit(tie),[[7,7,13,5,2],[7,7,13,5,2]]);
  const joker=detail([c(9,'c'),c(9,'s'),c(9,'d'),{joker:'red'},c(5,'d')],cards(8,8,8,8,14));
  assert.deepEqual(lit(joker),[[9,9,9,9],[8,8,8,8]]);
  assert.ok(joker.sides[0].cards.some(item=>item.decisive&&item.card.joker==='red'));
});
