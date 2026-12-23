const { createDeck, shuffle, findBestHand, compareHands, CoinTable } = require('./poker');

const MAX_PLAYERS = 8;
const MIN_SERIES_LENGTH = 1;
const MAX_SERIES_LENGTH = 99;
const DEFAULT_SERIES_LENGTH = 3;

function normalizeSeriesLength(value, fallback = DEFAULT_SERIES_LENGTH) {
  const seriesLength = value === undefined ? fallback : value;
  if (!Number.isInteger(seriesLength) || seriesLength < MIN_SERIES_LENGTH || seriesLength > MAX_SERIES_LENGTH) {
    throw new Error(`seriesLength must be an integer from ${MIN_SERIES_LENGTH} to ${MAX_SERIES_LENGTH}`);
  }
  return seriesLength;
}

const PHASES = Object.freeze({
  WAITING: 'WAITING',
  ROUND_1_COINS: 'ROUND_1_COINS',
  ROUND_2_COINS: 'ROUND_2_COINS',
  ROUND_3_COINS: 'ROUND_3_COINS',
  ROUND_4_COINS: 'ROUND_4_COINS',
  FINAL_REVEAL: 'FINAL_REVEAL',
  SETTLEMENT: 'SETTLEMENT',
  GAME_OVER: 'GAME_OVER'
});

class GameRoom {
  constructor({ players, botIds = [], handCardCount = 2, handUsageRule = 'any', historyVisibility = 'all', includeJokers = false, seriesLength = DEFAULT_SERIES_LENGTH, turnTimerEnabled = false, turnTimerSeconds = 0, spectatorSlots = 0, random = Math.random } = {}) {
    if (!players || players.length < 2) throw new Error('At least two players are required');
    if (players.length > MAX_PLAYERS) throw new Error(`At most ${MAX_PLAYERS} players are allowed`);
    if (new Set(players).size !== players.length) throw new Error('Player names must be unique');
    if (handCardCount !== 2 && handCardCount !== 3) throw new Error('handCardCount must be 2 or 3');
    if (!['any', 'all-hole'].includes(handUsageRule)) throw new Error('Invalid handUsageRule');
    if (!['all', 'self', 'none'].includes(historyVisibility)) throw new Error('Invalid historyVisibility');
    if (typeof includeJokers !== 'boolean') throw new Error('includeJokers must be a boolean');
    if (!Number.isInteger(spectatorSlots) || spectatorSlots < 0 || spectatorSlots > 8) throw new Error('spectatorSlots must be between 0 and 8');
    this.seriesLength = normalizeSeriesLength(seriesLength);
    // isBot is server-only. Player snapshots are projected by id below and
    // must never expose a human/bot distinction to other clients.
    this.botIds = new Set(Array.isArray(botIds) ? botIds.filter(id => players.includes(id)) : []);
    this.players = players.map(id => ({ id, isBot: this.botIds.has(id), holeCards: [], currentCoin: null, coinHistory: [], finalHand: null }));
    this.handCardCount = handCardCount;
    this.handUsageRule = handUsageRule;
    this.historyVisibility = historyVisibility;
    this.includeJokers = includeJokers;
    this.turnTimerEnabled = turnTimerEnabled;
    this.turnTimerSeconds = turnTimerSeconds;
    this.spectatorSlots = spectatorSlots;
    this.spectators = new Set();
    this.rematchConfirmed = new Set();
    this.comparisonSkipVotes = new Set();
    this.seriesHistory = [];
    this.lifetimeStats = new Map(this.players.map(player => [player.id, { correct: 0, wrong: 0 }]));
    this.comparisonSkip = false;
    this.replayEvents = [];
    this.eventSequence = 0;
    this.random = random;
    this.phase = PHASES.WAITING;
    this.roundId = 0;
    this.handOptions = null;
    this.communityCards = [];
    this.coinTable = null;
    this.deck = [];
    this.successCount = 0;
    this.failureCount = 0;
    this.lastResult = null;
    this.lastHand = null;
    this.roundActions = [[], [], [], []];
    this.comparisonSkipVotes.clear();
    this.comparisonSkip = false;
    this.closed = false;
  }

  start() {
    if (this.closed) throw new Error('Room is closed');
    if (![PHASES.WAITING, PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(this.phase)) throw new Error('Room cannot start from current phase');
    const startingNewSeries = this.phase === PHASES.WAITING || this.phase === PHASES.GAME_OVER;
    if (this.phase === PHASES.GAME_OVER) {
      this.successCount = 0;
      this.failureCount = 0;
    }
    if (startingNewSeries) this.seriesHistory = [];
    // Host edits configure the next deal. Keep every displayed hand and
    // its history bound to the rules under which the cards were dealt.
    const { handCardCount, handUsageRule, historyVisibility, includeJokers, spectatorSlots, seriesLength } = this;
    this.handOptions = Object.freeze({ handCardCount, handUsageRule, historyVisibility, includeJokers, spectatorSlots, seriesLength });
    this.deck = shuffle(createDeck({ includeJokers: this.includeJokers }), this.random);
    this.communityCards = [];
    this.players.forEach(player => {
      player.holeCards = this.deck.splice(0, this.handCardCount);
      player.currentCoin = null;
      player.finalHand = null;
      player.coinHistory = [];
    });
    this.coinTable = new CoinTable(this.players.map(player => player.id));
    this.phase = PHASES.ROUND_1_COINS;
    this.roundId += 1;
    this.lastResult = null;
    this.roundActions = [[], [], [], []];
    this.comparisonSkipVotes.clear();
    this.comparisonSkip = false;
    this.rematchConfirmed.clear();
    this.record('GAME_STARTED', { historyVisibility });
  }

  updateOptions(options = {}) {
    if (![PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(this.phase)) throw new Error('Room options can only be changed between hands');
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid room options');
    const allowed = new Set(['handCardCount', 'handUsageRule', 'historyVisibility', 'includeJokers', 'spectatorSlots', 'seriesLength']);
    for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown room option: ${key}`);
    const next = {
      handCardCount: options.handCardCount ?? this.handCardCount,
      handUsageRule: options.handUsageRule ?? this.handUsageRule,
      historyVisibility: options.historyVisibility ?? this.historyVisibility,
      includeJokers: Object.prototype.hasOwnProperty.call(options, 'includeJokers') ? options.includeJokers : this.includeJokers,
      spectatorSlots: options.spectatorSlots ?? this.spectatorSlots,
      seriesLength: Object.prototype.hasOwnProperty.call(options, 'seriesLength') ? normalizeSeriesLength(options.seriesLength) : this.seriesLength
    };
    if (![2, 3].includes(next.handCardCount)) throw new Error('handCardCount must be 2 or 3');
    if (!['any', 'all-hole'].includes(next.handUsageRule)) throw new Error('Invalid handUsageRule');
    if (!['all', 'self', 'none'].includes(next.historyVisibility)) throw new Error('Invalid historyVisibility');
    if (typeof next.includeJokers !== 'boolean') throw new Error('includeJokers must be a boolean');
    if (!Number.isInteger(next.spectatorSlots) || next.spectatorSlots < 0 || next.spectatorSlots > 8) throw new Error('spectatorSlots must be between 0 and 8');
    this.handCardCount = next.handCardCount;
    this.handUsageRule = next.handUsageRule;
    this.historyVisibility = next.historyVisibility;
    this.includeJokers = next.includeJokers;
    this.spectatorSlots = next.spectatorSlots;
    this.seriesLength = next.seriesLength;
    // Confirmations are for the next deal. Skip votes belong to the current reveal.
    this.rematchConfirmed.clear();
    this.record('ROOM_OPTIONS_UPDATED', { options: next });
    return next;
  }

  moveCoin(coin, toPlayer, fromPlayer = null) {
    const roundIdx = [PHASES.ROUND_1_COINS, PHASES.ROUND_2_COINS, PHASES.ROUND_3_COINS, PHASES.ROUND_4_COINS].indexOf(this.phase);
    if (roundIdx < 0) throw new Error('Coin selection is closed');
    const target = this.players.find(player => player.id === toPlayer);
    if (!target) throw new Error('Unknown target player');
    if (!Number.isInteger(coin) || coin < 1 || coin > this.players.length) throw new Error('Invalid coin');
    if (fromPlayer && this.coinTable.owners.get(coin) !== fromPlayer) throw new Error('Invalid source player');
    if (target.currentCoin !== null && !this.coinTable.owners.has(coin)) throw new Error('Player already owns a coin');
    const source = this.coinTable.owners.get(coin) ?? null;
    this.coinTable.move(coin, toPlayer, fromPlayer);
    this.roundActions[roundIdx].push({ type: 'MOVE', coin, toPlayer, fromPlayer: source });
    this.record('COIN_MOVED', { coin, toPlayer, fromPlayer });
    this.players.forEach(player => { player.currentCoin = null; });
    for (const [number, owner] of this.coinTable.owners) {
      this.players.find(player => player.id === owner).currentCoin = number;
    }
    if (this.coinTable.isComplete()) this.completeCoinRound();
  }

  returnCoin(coin, player) {
    const roundIdx = [PHASES.ROUND_1_COINS, PHASES.ROUND_2_COINS, PHASES.ROUND_3_COINS, PHASES.ROUND_4_COINS].indexOf(this.phase);
    if (roundIdx < 0) throw new Error('Coin selection is closed');
    if (!this.coinTable) throw new Error('Coin table is not initialized');
    this.coinTable.returnCoin(coin, player);
    this.roundActions[roundIdx].push({ type: 'RETURN', coin, player });
    const target = this.players.find(item => item.id === player);
    target.currentCoin = null;
    this.record('COIN_RETURNED', { coin, player });
  }

  completeCoinRound() {
    this.players.forEach(player => player.coinHistory.push(player.currentCoin));
    const completedPhase = this.phase;
    if (this.phase === PHASES.ROUND_1_COINS) {
      this.communityCards.push(...this.deck.splice(0, 3));
      this.phase = PHASES.ROUND_2_COINS;
    } else if (this.phase === PHASES.ROUND_2_COINS) {
      this.communityCards.push(this.deck.shift());
      this.phase = PHASES.ROUND_3_COINS;
    } else if (this.phase === PHASES.ROUND_3_COINS) {
      this.communityCards.push(this.deck.shift());
      this.phase = PHASES.ROUND_4_COINS;
    } else {
      this.phase = PHASES.FINAL_REVEAL;
      this.calculateFinalHands();
      this.settle();
    }
    this.record('ROUND_COMPLETED', { phase: completedPhase, coinHistory: this.players.map(player => ({ playerId: player.id, coin: player.currentCoin })) });
    if (completedPhase !== PHASES.ROUND_4_COINS) {
      this.roundId += 1;
      this.coinTable = new CoinTable(this.players.map(player => player.id));
      this.players.forEach(player => { player.currentCoin = null; });
    }
  }

  calculateFinalHands() {
    this.players.forEach(player => {
      player.finalHand = findBestHand(player.holeCards, this.communityCards, this.handOptions?.handUsageRule ?? this.handUsageRule);
    });
    this.record('FINAL_HANDS_CALCULATED');
  }

  comparisonPlayerScores(ordered, comparisons) {
    // Each player owns a left and a right comparison slot. A middle player
    // gets one result from each neighbour; an edge player has only one
    // neighbour, so that single comparison fills both slots. Every player
    // therefore contributes exactly two comparison credits per round.
    const scores = new Map(this.players.map(player => [player.id, { playerId: player.id, correct: 0, wrong: 0 }]));
    ordered.forEach((player, index) => {
      const adjacent = [];
      if (index > 0) adjacent.push(comparisons[index - 1]);
      if (index < ordered.length - 1) adjacent.push(comparisons[index]);
      if (adjacent.length === 1) adjacent.push(adjacent[0]);
      const score = scores.get(player.id);
      for (const comparison of adjacent) {
        if (comparison.passed) score.correct += 1;
        else score.wrong += 1;
      }
    });
    return [...scores.values()];
  }

  settle() {
    if (this.phase !== PHASES.FINAL_REVEAL) throw new Error('Final reveal is not ready');
    this.comparisonSkipVotes.clear();
    this.comparisonSkip = false;
    const ordered = [...this.players].sort((a, b) => b.currentCoin - a.currentCoin);
    const comparisons = [];
    let success = true;
    for (let i = 0; i < ordered.length - 1; i += 1) {
      const comparison = compareHands(ordered[i].finalHand, ordered[i + 1].finalHand);
      // Coin 1 represents the strongest predicted hand. Since reveals run
      // from the highest coin down to 1, hand strength must increase.
      const passed = comparison <= 0;
      comparisons.push({ higherCoin: ordered[i].currentCoin, lowerCoin: ordered[i + 1].currentCoin, higherPlayerId: ordered[i].id, lowerPlayerId: ordered[i + 1].id, passed, comparison });
      if (!passed) success = false;
    }
    if (success) this.successCount += 1;
    else this.failureCount += 1;
    const playerScores = this.comparisonPlayerScores(ordered, comparisons);
    for (const score of playerScores) {
      const stats = this.lifetimeStats.get(score.playerId) || { correct: 0, wrong: 0 };
      stats.correct += score.correct;
      stats.wrong += score.wrong;
      this.lifetimeStats.set(score.playerId, stats);
    }
    this.seriesHistory.push({ round: this.seriesHistory.length + 1, success, playerScores });
    this.lastResult = { success, comparisons };
    // Keep exactly one completed deal. Starting another hand replaces the
    // mutable table, but never changes this board or its visibility rules.
    this.lastHand = {
      roundId: this.roundId, handOptions: this.handOptions,
      successCount: this.successCount, failureCount: this.failureCount,
      communityCards: this.communityCards.slice(), result: this.lastResult,
      roundActions: this.roundActions.map(actions => actions.map(action => ({ ...action }))),
      players: this.players.map(p => ({ id: p.id, coinHistory: p.coinHistory.slice() })),
      finalHands: this.players.map(p => ({
        playerId: p.id, coin: p.currentCoin, holeCards: p.holeCards.slice(), hand: p.finalHand
      }))
    };
    const target = this.handOptions?.seriesLength ?? this.seriesLength;
    this.phase = (this.successCount >= target || this.failureCount >= target) ? PHASES.GAME_OVER : PHASES.SETTLEMENT;
    this.record('GAME_SETTLED', this.lastResult);
    return this.lastResult;
  }

  requestComparisonSkip(playerId) {
    if (![PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(this.phase) || !this.lastResult) throw new Error('Comparison skip is unavailable');
    if (!this.players.some(player => player.id === playerId)) throw new Error('Unknown player');
    if (this.comparisonSkip) return true;
    if (this.comparisonSkipVotes.has(playerId)) return false;
    this.comparisonSkipVotes.add(playerId);
    if (this.comparisonSkipVotes.size === this.players.length) this.comparisonSkip = true;
    this.record('COMPARISON_SKIP_VOTE', { playerId, votes: [...this.comparisonSkipVotes], completed: this.comparisonSkip });
    return this.comparisonSkip;
  }

  addSpectator(id) {
    if (this.spectators.size >= this.spectatorSlots) throw new Error('Spectator positions are full');
    if (this.players.some(player => player.id === id)) throw new Error('Player already exists');
    this.spectators.add(id);
    this.record('SPECTATOR_JOINED', { id });
  }

  removeSpectator(id) {
    this.spectators.delete(id);
    this.record('SPECTATOR_LEFT', { id });
  }

  confirmRematch(playerId) {
    if (this.closed) throw new Error('Room is closed');
    if (![PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(this.phase)) throw new Error('Rematch is unavailable');
    if (!this.players.some(player => player.id === playerId)) throw new Error('Unknown player');
    this.rematchConfirmed.add(playerId);
    this.record('REMATCH_CONFIRMED', { playerId });
    if (this.rematchConfirmed.size === this.players.length) this.start();
  }

  endGame() {
    if (![PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(this.phase)) throw new Error('Game cannot end now');
    this.phase = PHASES.GAME_OVER;
    this.closed = true;
    this.record('ROOM_ENDED');
  }

  record(type, payload = {}) {
    this.replayEvents.push({ sequence: ++this.eventSequence, type, payload });
  }

  getReplay() { return this.replayEvents.slice(); }

  getLastHand(viewerId) {
    if (!this.lastHand) return null;
    const { players, roundActions, ...hand } = this.lastHand;
    const visibility = hand.handOptions.historyVisibility;
    return {
      ...hand,
      roundActions: visibility === 'all' ? (roundActions || []).map(actions => actions.map(action => ({ ...action }))) : [],
      players: players.map(({ id, coinHistory }) => ({
        id, coinHistory: visibility === 'all' || (visibility === 'self' && id === viewerId) ? coinHistory.slice() : []
      }))
    };
  }

  getPlayerView(playerId) {
    const self = this.players.find(player => player.id === playerId);
    if (!self) throw new Error('Unknown player');
    const { historyVisibility, handUsageRule } = this.handOptions || this;
    return {
      phase: this.phase,
      communityCards: this.communityCards.slice(),
      ownHoleCards: self.holeCards.slice(),
      ownEstimatedHand: self.holeCards.length + this.communityCards.length >= 5
        ? self.finalHand || findBestHand(self.holeCards, this.communityCards, handUsageRule) : null,
      coinHistory: historyVisibility === 'none' ? [] : self.coinHistory.slice(),
      players: this.players.map(player => ({ id: player.id, currentCoin: player.currentCoin, coinHistory: historyVisibility === 'all' || (historyVisibility === 'self' && player.id === playerId) ? player.coinHistory.slice() : [] }))
    };
  }
}

module.exports = { GameRoom, PHASES, MAX_PLAYERS, MIN_SERIES_LENGTH, MAX_SERIES_LENGTH, DEFAULT_SERIES_LENGTH, normalizeSeriesLength };
