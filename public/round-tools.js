(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./player-marks'), require('./settlement-details'));
  else root.RoundTools = factory(root.PlayerMarks, root.SettlementDetails);
})(typeof window === 'object' ? window : this, function (Marks, Details) {
  'use strict';

  const stages = ['发牌', '翻牌', '转牌', '河牌', '揭示', '结算'];
  const stageCaptions = [
    '发牌 · 第 1 轮选币',
    '翻牌 · 第 2 轮选币',
    '转牌 · 第 3 轮选币',
    '河牌 · 最终选币',
    '揭示 · 全桌亮牌',
    '结算'
  ];
  const boardCounts = [0, 3, 4, 5, 5, 5];
  function boardAt(board, stage) {
    return Array.from({length:5}, (_, i) => i < boardCounts[stage] ? board[i] : null);
  }
  function invitation(href, roomId, role) {
    if (!/^[0-9A-F]{6}$/.test(roomId) || !['PLAYER','SPECTATOR'].includes(role)) return '';
    const page = new URL(href);
    const url = new URL(page.origin);
    url.pathname = page.pathname;
    url.searchParams.set('room', roomId);
    url.searchParams.set('role', role);
    return url.href;
  }
  function readInvitation(href) {
    const params = new URL(href).searchParams;
    const roomId = (params.get('room') || '').toUpperCase();
    const role = params.get('role') ?? 'PLAYER';
    if (!/^[0-9A-F]{6}$/.test(roomId) || !['PLAYER','SPECTATOR'].includes(role)) return null;
    return {roomId, role};
  }
  function qrImage(link, encoder) {
    if (!link || !encoder) return '';
    try {
      const code = encoder(0, 'M');
      code.addData(link);
      code.make();
      return code.createDataURL(5);
    } catch { return ''; } // Long URLs can still be copied.
  }

  // One guided hand, entirely local. The last round is played face up so
  // the learner can deduce the right coin even on their first attempt.
  const board = [{rank:13,suit:'c'}, {rank:8,suit:'d'}, {rank:6,suit:'s'}, {rank:8,suit:'h'}, {rank:4,suit:'d'}];
  const mine = [{rank:13,suit:'h'}, {rank:10,suit:'d'}];
  const partner = [{rank:13,suit:'s'}, {rank:11,suit:'s'}];
  function practiceHand(cards) {
    return {category:2, categoryName:'两对', tiebreak:[13,8,cards[1].rank],
      cards:[cards[0], board[0], board[1], board[3], cards[1]]};
  }
  function practice(step, coin) {
    const prompts = [
      '1 号代表最强。先拿一枚硬币。',
      '点自己面前的硬币，归还到公共区。',
      '队友拿了 1 号，点它抢过来。',
      '翻出三张牌。你有一对 K，重新选币。',
      '又翻出一张 8。现在是两对，再选一次。',
      '最后一轮练习亮牌。你该拿几号？'
    ];
    const stage = [0,0,0,1,2,3,5][step];
    const model = {
      stage:stages[stage], prompt:prompts[step], board:boardAt(board,stage),
      mine, partner:step >= 5 ? partner : [null,null],
      ownCoin:step === 1 ? coin : null, partnerCoin:step === 2 ? 1 : null,
      available:step === 1 ? [3 - coin] : step === 2 ? [2] : [1,2]
    };
    if (step === 6) {
      const me = {playerId:'你', coin, holeCards:mine, hand:practiceHand(mine)};
      const other = {playerId:'队友', coin:3-coin, holeCards:partner, hand:practiceHand(partner)};
      const [left,right] = coin === 2 ? [me,other] : [other,me];
      model.detail = Details.describe({
        higherPlayerId:left.playerId, lowerPlayerId:right.playerId, higherCoin:2, lowerCoin:1,
        comparison:left.hand.tiebreak[2] - right.hand.tiebreak[2], passed:coin === 2
      }, [left,right]);
    }
    return model;
  }

  function simulateRoundCoins(playerCount, actions, step) {
    const owners = new Map();
    const limit = Math.max(0, Math.min(step, actions.length));
    for (let i = 0; i < limit; i++) {
      const action = actions[i];
      if (!action) continue;
      if (action.type === 'RETURN') {
        if (owners.get(action.coin) === action.player) owners.delete(action.coin);
      } else if (action.type === 'MOVE') {
        for (const [coin, owner] of [...owners.entries()]) {
          if (owner === action.toPlayer && coin !== action.coin) owners.delete(coin);
        }
        owners.set(action.coin, action.toPlayer);
      }
    }
    const byPlayer = new Map();
    for (const [coin, owner] of owners.entries()) byPlayer.set(owner, coin);
    const publicCoins = [];
    for (let coin = 1; coin <= playerCount; coin++) {
      if (!owners.has(coin)) publicCoins.push(coin);
    }
    return { byPlayer, publicCoins };
  }

  function replayStage(hand, stage, viewer, spectator) {
    if (!hand) return null;
    const reveal = stage >= 4;
    const players = hand.finalHands.map(entry => {
      const history = hand.players.find(p => p.id === entry.playerId)?.coinHistory || [];
      const faceUp = reveal || spectator || viewer === entry.playerId;
      return {
        id:entry.playerId,
        cards:faceUp ? entry.holeCards : entry.holeCards.map(() => null),
        coin:reveal ? entry.coin : history[stage] ?? null,
        history:reveal ? history.slice(0, 4) : history.slice(0, stage),
        best:reveal ? entry.hand : null
      };
    });
    if (reveal) players.sort((a,b) => b.coin - a.coin);
    return {board:boardAt(hand.communityCards,stage), players};
  }

  // First-person table view for in-table replay: keeps the viewer at the
  // bottom seat and teammates in their original table seats across all stages.
  function replayTableView(hand, stage, viewer, spectator, moveStep = null) {
    if (!hand) return null;
    const clampedStage = Math.max(0, Math.min(stage, stages.length - 1));
    const reveal = clampedStage >= 4;
    const byId = new Map((hand.finalHands || []).map(entry => [entry.playerId, entry]));
    const seatOrder = (hand.players?.length ? hand.players.map(p => p.id) : [...byId.keys()]).filter(id => byId.has(id));
    const roundActions = clampedStage < 4 && Array.isArray(hand.roundActions?.[clampedStage]) ? hand.roundActions[clampedStage] : [];
    const stepped = clampedStage < 4 && moveStep !== null && roundActions.length > 0
      ? simulateRoundCoins(seatOrder.length, roundActions, moveStep)
      : null;
    const players = seatOrder.map(id => {
      const entry = byId.get(id);
      const history = hand.players?.find(p => p.id === id)?.coinHistory || [];
      const isSelf = !spectator && viewer === id;
      const faceUp = reveal || spectator || isSelf;
      const coin = stepped ? (stepped.byPlayer.get(id) ?? null) : (reveal ? entry.coin : (history[clampedStage] ?? null));
      return {
        id,
        cards: faceUp ? entry.holeCards : entry.holeCards.map(() => null),
        coin,
        history: reveal ? history.slice(0, 4) : history.slice(0, clampedStage),
        best: reveal || (clampedStage === 3 && (isSelf || spectator)) ? entry.hand : null
      };
    });
    const self = spectator ? null : (players.find(p => p.id === viewer) || null);
    const opponents = self ? players.filter(p => p.id !== self.id) : players;
    const sortedFinalHands = [...(hand.finalHands || [])].sort((a, b) => b.coin - a.coin);
    const comparisons = (hand.result?.comparisons || []).map((item, index) => ({
      ...item, index, completed: true, active: false
    }));
    return {
      stage: clampedStage,
      stageLabel: stages[clampedStage],
      stageCaption: stageCaptions[clampedStage],
      board: boardAt(hand.communityCards || [], clampedStage),
      self,
      opponents,
      players,
      publicCoins: stepped ? stepped.publicCoins : [],
      hasRoundMoves: roundActions.length > 0,
      moveCount: roundActions.length,
      compactSeats: opponents.length > 4,
      denseSettlement: sortedFinalHands.length > 5,
      sortedFinalHands,
      comparisons,
      seriesLength: hand.handOptions?.seriesLength || 3,
      successCount: hand.successCount || 0,
      failureCount: hand.failureCount || 0,
      success: Boolean(hand.result?.success)
    };
  }

  function guessesFor(hand, viewer, markFor) {
    const rows = [];
    for (const entry of hand.finalHands) {
      if (entry.playerId === viewer) continue;
      const mark = markFor(entry.playerId);
      if (!mark?.category && !mark?.cards?.length) continue;
      const actual = new Set(entry.holeCards.map(Marks.cardKey));
      const cards = mark.cards.map(card => ({card:{...card}, hit:actual.has(Marks.cardKey(card))}));
      rows.push({
        id:entry.playerId, cards, category:mark.category,
        categoryHit:mark.category ? Marks.CATEGORIES[entry.hand.category] === mark.category : null
      });
    }
    return rows;
  }
  // Line up hits with their guesses before filling the remaining slots.
  // A card the player did not attempt stays neutral.
  function alignCards(guesses, actual) {
    const matched = new Set(guesses.filter(g => g.hit).map(g => Marks.cardKey(g.card)));
    const rest = actual.filter(card => !matched.has(Marks.cardKey(card)));
    return actual.map((_,i) => {
      const guess = guesses[i];
      const hit = !!guess?.hit;
      const card = hit ? actual.find(c => Marks.cardKey(c) === Marks.cardKey(guess.card)) : rest.shift();
      return {card,hit};
    });
  }
  function counts(rows) {
    const score = {types:0, typesHit:0, cards:0, cardsHit:0};
    for (const row of rows) {
      if (row.category) { score.types++; if (row.categoryHit) score.typesHit++; }
      score.cards += row.cards.length;
      score.cardsHit += row.cards.filter(item => item.hit).length;
    }
    return score;
  }
  function recordGuesses(previous, hand, viewer, markFor) {
    if (previous?.roundId >= hand.roundId) return previous;
    const rows = guessesFor(hand, viewer, markFor);
    const totals = counts(rows);
    for (const key of Object.keys(totals)) totals[key] += previous?.totals[key] || 0;
    return {roundId:hand.roundId, rows, totals};
  }

  return { stages, invitation, readInvitation, qrImage, practice, replayStage, replayTableView, recordGuesses, alignCards, counts };
});
