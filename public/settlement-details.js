(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SettlementDetails = api;
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';
  const rank = value => ({14:'A',13:'K',12:'Q',11:'J'})[value] || String(value);
  function decidingPart(category, index) {
    if (category === 0 || category === 5) return `从大到小第 ${index + 1} 张牌`;
    if (category === 4 || category === 8) return '顺子的最高牌';
    if (category === 6) return index === 0 ? '三条的点数' : '对子的点数';
    if (category === 2) return ['较大对子的点数','较小对子的点数','踢脚牌'][index];
    if (index === 0) return ({1:'对子的点数',3:'三条的点数',7:'四条的点数'})[category] || '主要牌点';
    return `第 ${index} 张踢脚牌`;
  }
  function compareStrength(a,b) {
    if(a.category!==b.category)return a.category-b.category;
    const left=a.tiebreak||[],right=b.tiebreak||[];
    for(let i=0;i<Math.max(left.length,right.length);i++){
      const delta=(left[i]||0)-(right[i]||0);
      if(delta)return delta;
    }
    return 0;
  }
  function actualOrder(hands) {
    const ordered=[...hands].sort((a,b)=>compareStrength(a.hand,b.hand)||b.coin-a.coin);
    return ordered.map((entry,i)=>({
      coin:entry.coin,
      relation:i===0?'':compareStrength(ordered[i-1].hand,entry.hand)===0?'=':'＜'
    }));
  }
  // Align groups and kickers in scoring order. The source cards stay in
  // deal order, including any jokers with a resolved suit and rank.
  function comparisonSide(entry, decidingIndex, tie) {
    const {cards=[],category,tiebreak=[]}=entry.hand;
    const sequence=category===4||category===8;
    const order=card=>sequence
      ? -(card.rank===14 && tiebreak[0]===5 ? 1 : card.rank)
      : tiebreak.indexOf(card.rank);
    const ordered=cards.slice().sort((a,b)=>order(a)-order(b));
    // For different categories, identify the full pattern on each side.
    // For identical categories, only the first unequal score matters.
    const patternRanks=category===2 ? 2 : [0,1,3,7].includes(category) ? 1 : 0;
    const keys=decidingIndex>=0 ? [tiebreak[decidingIndex]] :
      !tie&&patternRanks ? tiebreak.slice(0,patternRanks) : ordered.map(card=>card.rank);
    return {entry, cards:ordered.map(card=>({
      card, decisive:keys.includes(card.rank), rankLabel:rank(card.rank)
    }))};
  }
  function describe(record, finalHands) {
    if (!record) return null;
    const left = finalHands.find(entry => entry.playerId === record.higherPlayerId) || null;
    const right = finalHands.find(entry => entry.playerId === record.lowerPlayerId) || null;
    const symbol = record.comparison === 0 ? '=' : record.comparison < 0 ? '＜' : '＞';
    const verdict = record.comparison === 0 ? '平局通过' : record.passed ? '通过' : '失败';
    let explanation = '', decidingIndex = -1;
    if (!left?.hand || !right?.hand) return {left,right,symbol,verdict,reason:'牌组信息暂不可用。'};
    if (record.comparison === 0) {
      explanation = '两组牌的比较点数完全相同，平局也符合顺序。花色不参与大小比较。';
    } else if (left.hand.category !== right.hand.category) {
      explanation = `牌型不同：${left.hand.categoryName} ${symbol} ${right.hand.categoryName}。`;
    } else {
      const a = left.hand.tiebreak || [], b = right.hand.tiebreak || [];
      const index = a.findIndex((value, i) => value !== b[i]);
      decidingIndex=index;
      explanation = index >= 0
        ? `同为${left.hand.categoryName}，比较${decidingPart(left.hand.category,index)}：${rank(a[index])} ${symbol} ${rank(b[index])}。`
        : `${left.hand.categoryName} ${symbol} ${right.hand.categoryName}。`;
    }
    const ordering = record.comparison === 0 ? '' : record.passed
      ? `${record.lowerCoin} 号比 ${record.higherCoin} 号强，顺序正确。`
      : `${record.higherCoin} 号比 ${record.lowerCoin} 号强，顺序不符。`;
    const tie=record.comparison===0;
    const sides=[left,right].map(entry=>comparisonSide(entry,decidingIndex,tie));
    return {left,right,sides,symbol,verdict,passed:record.passed,tie,reason:explanation + ordering};
  }
  return { describe, actualOrder };
});
