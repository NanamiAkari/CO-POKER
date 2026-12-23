(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./round-tools'), require('./settlement-details'));
  else root.RoundPanels = factory(root.RoundTools, root.SettlementDetails);
})(typeof window === 'object' ? window : this, function (Tools, Details) {
  'use strict';

  function create({ Vue, state, role, playerId, roomId, marks, openPanel, closePanel, panel, sendRead, tone, notify, browser, onBeforeReplayMove, reducedMotion }) {
    const { ref, computed, reactive } = Vue;
    const practiceStep = ref(0), practiceCoin = ref(null);
    const lesson = computed(() => Tools.practice(practiceStep.value, practiceCoin.value));
    function practice(retry = false) {
      practiceStep.value = retry ? 5 : 0;
      practiceCoin.value = null;
      if (panel.value !== 'practice') openPanel('practice');
    }
    function choose(coin) {
      if (practiceStep.value >= 6 || ![1,2].includes(coin)) return;
      if (practiceStep.value === 1 && coin !== practiceCoin.value) return;
      if (practiceStep.value === 2 && coin !== 1) return;
      practiceCoin.value = coin;
      practiceStep.value++;
      tone('coin');
    }

    const invitationRole = ref('PLAYER');
    const openSeats = computed(() => state.phase === 'WAITING' ? Math.max(0, state.maxPlayers - state.players.length) : 0);
    const openWatch = computed(() => Math.max(0,
      Math.min(state.options.spectatorSlots || 0, state.handOptions?.spectatorSlots ?? 8) - state.spectators.length));
    const inviteRole = computed(() => {
      if (!openSeats.value) return openWatch.value ? 'SPECTATOR' : '';
      return openWatch.value ? invitationRole.value : 'PLAYER';
    });
    const inviteURL = computed(() => Tools.invitation(browser.location.href, roomId.value, inviteRole.value));
    const qr = computed(() => Tools.qrImage(inviteURL.value, browser.qrcode));
    const loopback = computed(() => /^(localhost|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(browser.location.hostname));
    function invite() {
      invitationRole.value = openSeats.value ? 'PLAYER' : 'SPECTATOR';
      openPanel('invite');
    }

    // In-table replay is independent of the live table queue. It renders
    // directly on the game table from the viewer's own first-person perspective.
    const replaying = ref(false), last = ref(null), stage = ref(0), moveStep = ref(null), playing = ref(false);
    const pair = ref(0), seeGuesses = ref(false), summaryIndex = ref(0);
    const comparisonHover = ref(null), comparisonFocus = ref(null), comparisonPinned = ref(null);
    const hand = computed(() => state.result ? state : last.value);
    const snapshot = computed(() => Tools.replayStage(hand.value, stage.value, playerId.value, role.value === 'SPECTATOR'));
    const tableView = computed(() => Tools.replayTableView(hand.value, stage.value, playerId.value, role.value === 'SPECTATOR', moveStep.value));
    const summaryEntry = computed(() => tableView.value?.sortedFinalHands[summaryIndex.value] || tableView.value?.sortedFinalHands[0] || null);
    const comparison = computed(() => hand.value && Details.describe(hand.value.result.comparisons[pair.value], hand.value.finalHands));
    const inspectedComparison = computed(() => {
      if (!replaying.value || stage.value !== 5 || !tableView.value) return null;
      const index = comparisonHover.value ?? comparisonFocus.value ?? comparisonPinned.value;
      return index === null ? null : tableView.value.comparisons.find(step => step.index === index) || null;
    });
    const comparisonDetail = computed(() => inspectedComparison.value && hand.value ? Details.describe(inspectedComparison.value, hand.value.finalHands) : null);

    let readTimer, playToken = 0, playTimers = new Set(), detailCloseTimer;
    function clearPlayTimers() {
      for (const id of playTimers) clearTimeout(id);
      playTimers.clear();
    }
    function waitPlay(ms) {
      return new Promise(resolve => {
        const id = setTimeout(() => { playTimers.delete(id); resolve(); }, ms);
        playTimers.add(id);
      });
    }
    function stopPlay() {
      playToken++;
      playing.value = false;
      clearPlayTimers();
    }
    function closeComparisonDetail() {
      clearTimeout(detailCloseTimer);
      comparisonHover.value = null;
      comparisonFocus.value = null;
      comparisonPinned.value = null;
    }
    function hoverComparison(index) { clearTimeout(detailCloseTimer); comparisonHover.value = index; }
    function keepComparisonDetail() { clearTimeout(detailCloseTimer); }
    function leaveComparisonDetail() { clearTimeout(detailCloseTimer); detailCloseTimer = setTimeout(() => { comparisonHover.value = null; }, 350); }
    function toggleComparisonDetail(index) {
      if (comparisonPinned.value === index) { closeComparisonDetail(); return; }
      comparisonPinned.value = index;
    }
    function syncSummaryOwner() {
      const list = tableView.value?.sortedFinalHands || [];
      summaryIndex.value = Math.max(0, list.findIndex(entry => entry.playerId === playerId.value));
    }
    function replay() {
      stopPlay();
      closeComparisonDetail();
      if (panel.value) closePanel();
      replaying.value = true;
      stage.value = 0;
      moveStep.value = null;
      seeGuesses.value = false;
      pair.value = 0;
      if (state.result || (last.value && last.value.roundId === state.lastHandId)) {
        syncSummaryOwner();
        return;
      }
      last.value = null;
      clearTimeout(readTimer);
      const fail = () => {
        if (replaying.value && !hand.value) {
          replaying.value = false;
          notify('复盘暂时无法加载，请重试', true);
        }
      };
      if (!sendRead({type:'GET_LAST_HAND',roomId:roomId.value})) return fail();
      readTimer = setTimeout(fail, 5000);
    }
    function closeReplay() {
      stopPlay();
      closeComparisonDetail();
      clearTimeout(readTimer);
      replaying.value = false;
      moveStep.value = null;
      seeGuesses.value = false;
      if (panel.value === 'guesses') closePanel();
    }
    function openGuesses() {
      stopPlay();
      seeGuesses.value = true;
      openPanel('guesses');
    }
    function closeGuesses() {
      seeGuesses.value = false;
      if (panel.value === 'guesses') closePanel();
    }
    function acceptReplay(message) {
      if (message.roomId !== roomId.value || state.result || message.hand?.roundId !== state.lastHandId) return;
      clearTimeout(readTimer);
      last.value = message.hand;
      syncSummaryOwner();
    }
    function selectStage(index) {
      stopPlay();
      closeComparisonDetail();
      seeGuesses.value = false;
      stage.value = Math.max(0, Math.min(index, Tools.stages.length - 1));
      moveStep.value = null;
      if (stage.value === 5) {
        syncSummaryOwner();
        pair.value = Math.max(0, (hand.value?.result?.comparisons || []).findIndex(item => !item.passed));
      }
    }
    async function runRoundMoves(s, token) {
      const actions = hand.value?.roundActions?.[s] || [];
      if (!actions.length) return false;
      const slow = reducedMotion?.();
      moveStep.value = 0;
      await waitPlay(slow ? 220 : 620);
      if (token !== playToken || !replaying.value) return true;
      const stepMs = slow ? 180 : Math.min(480, Math.max(240, Math.floor(2500 / actions.length)));
      for (let step = 1; step <= actions.length; step++) {
        if (token !== playToken || !replaying.value) return true;
        const animate = onBeforeReplayMove ? onBeforeReplayMove() : null;
        moveStep.value = step;
        tone('coin');
        if (animate) await animate();
        await waitPlay(stepMs);
      }
      if (token === playToken && replaying.value) moveStep.value = null;
      return true;
    }
    async function replayRound() {
      if (!hand.value || stage.value >= 4) return;
      if (!hand.value.roundActions?.[stage.value]?.length) return;
      stopPlay();
      const token = ++playToken;
      playing.value = true;
      await runRoundMoves(stage.value, token);
      if (token === playToken) playing.value = false;
    }
    async function togglePlay() {
      if (playing.value) { stopPlay(); return; }
      if (!hand.value) return;
      stopPlay();
      closeComparisonDetail();
      const token = ++playToken;
      playing.value = true;
      const slow = reducedMotion?.();
      const startStage = stage.value >= 5 ? 0 : stage.value;
      for (let s = startStage; s < Tools.stages.length; s++) {
        if (token !== playToken || !replaying.value) return;
        stage.value = s;
        moveStep.value = null;
        if (s > startStage && s <= 4) tone('card');
        if (s < 4) {
          const playedMoves = await runRoundMoves(s, token);
          if (token !== playToken || !replaying.value) return;
          await waitPlay(playedMoves ? (slow ? 400 : 850) : (slow ? 650 : 1500));
        } else if (s === 4) {
          await waitPlay(slow ? 750 : 1850);
        } else {
          syncSummaryOwner();
          tone(hand.value.result?.success ? 'win' : 'card');
        }
      }
      if (token === playToken) playing.value = false;
    }

    // No WebSocket payload contains private guesses or their scores. One
    // tab keeps the last guesses and the room totals across a seat resume.
    const storageKey = 'poker.guessBook.v1';
    const book = ref(null);
    const rows = computed(() => {
      if (!hand.value || !book.value || hand.value.roundId !== book.value.roundId) return [];
      return book.value.rows.flatMap(row => {
        const actual = hand.value.finalHands.find(entry => entry.playerId === row.id);
        if (!actual) return [];
        return [{...row, actual, aligned:Tools.alignCards(row.cards, actual.holeCards)}];
      });
    });
    const stats = computed(() => {
      const recent = Tools.counts(rows.value);
      const total = book.value?.totals || recent;
      return [{key:'types',label:'牌型'}, {key:'cards',label:'底牌'}].map(({key,label}) => ({
        label, hit:recent[key+'Hit'], count:recent[key], total:total[key], hits:total[key+'Hit'],
        rate:total[key] ? Math.round(total[key+'Hit'] * 100 / total[key])+'%' : '—'
      }));
    });
    function sync(next, resumed) {
      if (resumed && role.value === 'PLAYER') {
        try {
          const saved = JSON.parse(browser.sessionStorage.getItem(storageKey));
          // A reload can land between the final coin and scoring this hand.
          if (saved?.roomId === roomId.value && saved.playerId === playerId.value &&
              saved.book?.roundId > 0 && saved.book.roundId <= next.lastHandId &&
              Array.isArray(saved.book.rows) && saved.book.totals) book.value = saved.book;
        } catch { /* In-memory results are enough when storage is unavailable. */ }
      }
      if (!next.result || role.value !== 'PLAYER' || !next.roundId || book.value?.roundId === next.roundId) return;
      book.value = Tools.recordGuesses(book.value, next, playerId.value, marks.markFor);
      try {
        browser.sessionStorage.setItem(storageKey, JSON.stringify({roomId:roomId.value,playerId:playerId.value,book:book.value}));
      } catch { /* Keep this tab's running totals in memory. */ }
      marks.resetRoom();
    }
    function reset(keepSeat) {
      stopPlay();
      closeComparisonDetail();
      clearTimeout(readTimer);
      replaying.value = false;
      moveStep.value = null;
      seeGuesses.value = false;
      last.value = null;
      book.value = null;
      if (!keepSeat) {
        try { browser.sessionStorage.removeItem(storageKey); } catch { /* No storage. */ }
      }
    }
    return reactive({ practiceStep, lesson, practice, choose,
      invite, invitationRole, inviteRole, inviteURL, qr, loopback, openSeats, openWatch,
      replaying, replay, closeReplay, acceptReplay, hand, stage, stages:Tools.stages, selectStage,
      moveStep, playing, togglePlay, stopPlay, replayRound,
      snapshot, tableView, summaryIndex, summaryEntry, comparison, pair,
      inspectedComparison, comparisonDetail, comparisonHover, comparisonFocus, comparisonPinned,
      hoverComparison, keepComparisonDetail, leaveComparisonDetail, toggleComparisonDetail, closeComparisonDetail,
      seeGuesses, openGuesses, closeGuesses, rows, stats, sync, reset });
  }

  return {create};
});
