/* A single presentation layer owns the table. Server snapshots remain authoritative. */
(() => {
  'use strict';
  const { createApp, ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
  const Art = window.TabletopArt;
  const Highlights = window.HandHighlights;
  const Marks = window.PlayerMarks;
  const COIN_PHASES = ['ROUND_1_COINS', 'ROUND_2_COINS', 'ROUND_3_COINS', 'ROUND_4_COINS'];
  const SERIES_PRESETS = [1, 2, 3, 4, 5];
  const MAX_SERIES_LENGTH = 99;
  const clampVolume = (value, fallback = 1) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
  };
  const freshState = () => ({phase:'WAITING',players:[],spectators:[],communityCards:[],ownHoleCards:[],coinHistory:[],finalHands:[],result:null,hostId:null,maxPlayers:8,options:{handCardCount:2,handUsageRule:'any',historyVisibility:'all',includeJokers:false,seriesLength:3},successCount:0,failureCount:0,rematchConfirmed:[],comparisonSkip:false,comparisonSkipVotes:[],seriesHistory:[],lifetimeStats:[],bots:[]});
  const saved = (() => { try { return JSON.parse(localStorage.getItem('poker.preferences.v2') || '{}'); } catch { return {}; } })();
  const app = createApp({setup() {
    const inRoom=ref(false), panel=ref(null), ruleStep=ref(0), roomId=ref(''), playerId=ref(''), role=ref('PLAYER');
    const name=ref(saved.name || ''), joinCode=ref(''), joinRole=ref('PLAYER');
    const connected=ref(false), pending=ref(false), busy=ref(false), scale=ref(1), fullscreen=ref(false);
    const state=reactive(freshState()), presentation=ref('idle'), revealIndex=ref(0), selectionLit=ref(false), compareIndex=ref(0), verdictVisible=ref(false), summaryIndex=ref(0);
    const activeSeatAction=ref(null);
    const completedComparisonCount=ref(0), comparisonHover=ref(null), comparisonFocus=ref(null), comparisonPinned=ref(null), seriesTableMode=ref('series'), honorTip=ref(null);
    const notice=ref(''), noticeError=ref(false);
    // v0.11.0 shipped a 70% default and v0.11.1 a 30% one. Both exact values
    // are treated as the old defaults and migrate once to the quieter 10%;
    // after the saved preferences carry the version, custom values stay.
    const savedMusicVersion=Number(saved.musicDefaultVersion)||0;
    const savedMusic=clampVolume(saved.volumes?.music,.1);
    const musicDefault=savedMusicVersion<2&&(savedMusic===.7||savedMusic===.3)?.1:savedMusic;
    const prefs=reactive({
      sound:saved.sound===true,
      reducedMotion:saved.reducedMotion ?? window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      pace:saved.pace==='standard'?'standard':'relaxed',
      volumes:{
        master:clampVolume(saved.volumes?.master,1),
        table:clampVolume(saved.volumes?.table,1),
        tomatoThrow:clampVolume(saved.volumes?.tomatoThrow,1),
        tomatoImpact:clampVolume(saved.volumes?.tomatoImpact,1),
        music:musicDefault
      }
    });
    const roomSettings=reactive({handCardCount:2,handUsageRule:'any',historyVisibility:'all',spectatorSlots:2,includeJokers:false,seriesLength:3});
    const seriesLengthPreset=ref(SERIES_PRESETS.includes(roomSettings.seriesLength)?roomSettings.seriesLength:'custom');
    const customSeriesLength=ref(SERIES_PRESETS.includes(roomSettings.seriesLength)?6:roomSettings.seriesLength);
    const pendingCoins=ref(new Set()), animatingCoins=ref(new Set());
    let socket=null, socketSerial=0, queue=Promise.resolve(), generation=0, noticeTimer, pendingTimer, pendingCommand=null, audioContext, coinTimers=new Map(), coinFlights=new Map();
    let lastResultKey='', activeFlights=new Set(), focusBeforePanel=null, detailCloseTimer;
    let receivedResultKey='', liveSkipState=null;
    const retiredResultKeys=new Set();
    const tomatoSound=window.TomatoSound.create({
      getContext:()=>audioContext,
      enabled:()=>prefs.sound,
      isVisible:()=>document.visibilityState!=='hidden',
      volume:kind=>clampVolume(prefs.volumes.master)*clampVolume(kind==='throw'?prefs.volumes.tomatoThrow:prefs.volumes.tomatoImpact)
    });
    const chat=window.RoomChat.create({Vue,roomId,playerId,connected,send(payload){
      if(!socket||socket.readyState!==WebSocket.OPEN)return false;
      socket.send(JSON.stringify(payload));return true;
    }});
    const tomato=window.TomatoInteractions.create({roomId,playerId,document,frame:window,reducedMotion:()=>prefs.reducedMotion,onThrow:()=>tomatoSound.playThrow(),onImpact:()=>tomatoSound.playImpact(),send(payload){
      if(!socket||socket.readyState!==WebSocket.OPEN)return false;
      socket.send(JSON.stringify(payload));return true;
    }});
    const isHost=computed(()=>state.hostId===playerId.value);
    const isResult=computed(()=>Boolean(state.result));
    const resultPresented=computed(()=>['summary','table'].includes(presentation.value));
    const displayedSuccessCount=computed(()=>Math.max(0,state.successCount-(state.result?.success&&!resultPresented.value?1:0)));
    const displayedFailureCount=computed(()=>Math.max(0,state.failureCount-(state.result&&!state.result.success&&!resultPresented.value?1:0)));
    const handCount=computed(()=>state.options?.handCardCount || 2);
    const opponents=computed(()=>state.players.filter(p=>p.id!==playerId.value));
    // Up to eight players share the table. When more than four opponents are
    // seated the row switches to a compact seat treatment so every seat keeps
    // its own coin and tomato action anchor inside the fixed 1200x760 canvas.
    const maxPlayers=computed(()=>state.maxPlayers||8);
    // The lobby grows with the actual player count instead of reserving all
    // eight seats. Keep one invite slot while there is still room.
    const emptySeatCount=computed(()=>state.phase==='WAITING'?Math.min(1,Math.max(0,maxPlayers.value-state.players.length)):0);
    const compactSeats=computed(()=>opponents.value.length+emptySeatCount.value>4);
    const bots=computed(()=>Array.isArray(state.bots)?state.bots:[]);
    const seriesLength=computed(()=>{
      const value=Number(state.options?.seriesLength);
      return Number.isInteger(value)&&value>=1?value:3;
    });
    const compactScorePips=computed(()=>seriesLength.value>7);
    // Three match-point cues share the "音乐" volume and only ever play at the
    // start of a deciding hand. Each cue keeps its own audio element so a
    // switch never restarts the track that is still running.
    const CUE_SOURCES={
      tie:'/assets/bgm/match-point.mp3?v=20261127-match-point-cues',
      win:'/assets/bgm/win-match-point.mp3?v=20261127-match-point-cues',
      lose:'/assets/bgm/lose-match-point.mp3?v=20261127-match-point-cues'
    };
    const cuePlayers={};
    for(const [cue,src] of Object.entries(CUE_SOURCES)){
      cuePlayers[cue]=window.MatchPointMusic.create({
        src,
        enabled:()=>prefs.sound,
        volume:()=>clampVolume(prefs.volumes.master)*clampVolume(prefs.volumes.music)
      });
    }
    // Room rules can be edited in the lobby and between hands. The series
    // target is intentionally frozen while a series is still running.
    const roomSettingsEditable=computed(()=>['WAITING','SETTLEMENT','GAME_OVER'].includes(state.phase));
    const canEditSeriesLength=computed(()=>state.phase!=='SETTLEMENT');
    const roomSettingsHint=computed(()=>{
      if(state.phase==='GAME_OVER')return '本场已结束。修改后，所有玩家需要重新确认下一场。';
      if(state.phase==='SETTLEMENT')return '修改后从下一局开始生效；场次长度需要等整场结束后再改。';
      return '修改后从本场开始生效。';
    });
    const matchPointCue=computed(()=>window.MatchPointMusic.matchPointCue({
      seriesLength:seriesLength.value,
      successCount:state.successCount,
      failureCount:state.failureCount,
      phase:state.phase
    }));
    function stopMatchPointCues(){for(const player of Object.values(cuePlayers))player.stop();}
    function resetMatchPointCues(){for(const player of Object.values(cuePlayers))player.reset();}
    function unlockMatchPointCues(){
      if(!prefs.sound)return;
      // Keep the gesture warm-up lazy: only the active cue (or an already
      // created cue waiting for a retry) needs an audio element. This avoids
      // downloading all three long tracks on the first click in a room that
      // is nowhere near match point.
      for(const [cue,player] of Object.entries(cuePlayers)){
        if(player.element||cue===matchPointCue.value)player.unlock?.();
      }
    }
    function playMatchPointCue(cue=matchPointCue.value){
      if(!prefs.sound||!cue||!cuePlayers[cue])return false;
      for(const [name,player] of Object.entries(cuePlayers))if(name!==cue)player.stop();
      const player=cuePlayers[cue];
      // Every deciding hand restarts its cue from the beginning, even when the
      // same track is still running from the previous hand.
      player.reset();
      return player.play();
    }
    const canAddBot=computed(()=>isHost.value&&state.phase==='WAITING'&&state.players.length<maxPlayers.value&&!pending.value&&!busy.value);
    const myCoin=computed(()=>state.players.find(p=>p.id===playerId.value)?.currentCoin ?? null);
    const availableCoins=computed(()=>state.phase==='WAITING'?[]:Array.from({length:state.players.length},(_,i)=>i+1).filter(n=>!state.players.some(p=>p.currentCoin===n)));
    // Coin flights are independent. Only a blocking table presentation
    // (deal, round change, reveal) may freeze the whole tray.
    const canAct=computed(()=>connected.value&&role.value==='PLAYER'&&!busy.value&&COIN_PHASES.includes(state.phase));
    // Spectators watch only: tomato throws and private player marks are
    // player-only social actions.
    const canSendTomato=computed(()=>connected.value&&!isResult.value&&role.value==='PLAYER');
    const canOpenSeatActions=computed(()=>connected.value&&inRoom.value&&role.value==='PLAYER');
    const marks=Marks.create({
      Vue,
      storage:typeof localStorage==='undefined'?null:localStorage,
      roomId,
      playerId,
      handCount,
      includeJokers:computed(()=>state.options?.includeJokers===true)
    });
    const canTakeCoin=computed(()=>canAct.value&&myCoin.value===null);
    const showSkipComparison=computed(()=>role.value==='PLAYER'&&Boolean(state.result)&&['hold','select','gap','compare'].includes(presentation.value));
    const hasSkippedComparison=computed(()=>state.comparisonSkipVotes.includes(playerId.value));
    const canSkipComparison=computed(()=>showSkipComparison.value&&connected.value&&!pending.value&&!hasSkippedComparison.value&&!state.comparisonSkip);
    const confirmed=computed(()=>state.rematchConfirmed.includes(playerId.value));
    const communitySlots=computed(()=>Array.from({length:5},(_,i)=>state.communityCards[i] || null));
    const phases=['发牌','翻牌','转牌','河牌','揭示'];
    const phaseIndex=computed(()=>isResult.value?4:COIN_PHASES.indexOf(state.phase));
    const sortedFinalHands=computed(()=>[...state.finalHands].sort((a,b)=>b.coin-a.coin));
    const denseSettlement=computed(()=>sortedFinalHands.value.length>5);
    const seriesHistory=computed(()=>Array.isArray(state.seriesHistory)?state.seriesHistory:[]);
    const seriesRows=computed(()=>{
      const history=seriesHistory.value;
      return state.players.map((player,index)=>{
        // New snapshots carry two comparison credits per player per round.
        // The correctPlayerIds fallback keeps older in-memory rooms readable.
        const rounds=history.map(round=>{
          const score=Array.isArray(round.playerScores)?round.playerScores.find(item=>item.playerId===player.id):null;
          if(score)return {correct:Number(score.correct)||0,wrong:Number(score.wrong)||0};
          const ok=Array.isArray(round.correctPlayerIds)&&round.correctPlayerIds.includes(player.id);
          return {correct:ok?1:0,wrong:ok?0:1};
        });
        const correct=rounds.reduce((sum,round)=>sum+round.correct,0);
        const wrong=rounds.reduce((sum,round)=>sum+round.wrong,0);
        return {playerId:player.id,rounds,correct,wrong,index};
      }).sort((a,b)=>b.correct-a.correct||a.wrong-b.wrong||a.index-b.index);
    });
    const lifetimeRows=computed(()=>{
      const stats=new Map((Array.isArray(state.lifetimeStats)?state.lifetimeStats:[]).map(item=>[item.playerId,item]));
      return state.players.map((player,index)=>{
        const item=stats.get(player.id)||{};
        const correct=item.correct||0, wrong=item.wrong||0;
        return {playerId:player.id,correct,wrong,index};
      }).sort((a,b)=>b.correct-a.correct||a.wrong-b.wrong||a.index-b.index);
    });
    const podiumRows=computed(()=>lifetimeRows.value.slice(0,3));
    const restRows=computed(()=>lifetimeRows.value.slice(3));
    const revealEntry=computed(()=>sortedFinalHands.value[revealIndex.value]);
    const comparison=computed(()=>state.result?.comparisons[compareIndex.value]);
    const compareEntries=computed(()=>comparison.value?[comparison.value.higherPlayerId,comparison.value.lowerPlayerId].map(id=>state.finalHands.find(p=>p.playerId===id)).filter(Boolean):[]);
    const comparisonSymbol=computed(()=>comparison.value?.comparison===0?'=':comparison.value?.comparison<0?'＜':'＞');
    const summaryEntry=computed(()=>sortedFinalHands.value[summaryIndex.value] || sortedFinalHands.value[0]);
    const comparisonSteps=computed(()=>(state.result?.comparisons || []).map((item,index)=>({
      ...item,index,
      completed:presentation.value==='summary'||index<completedComparisonCount.value,
      active:presentation.value==='compare'&&index===compareIndex.value,
      entries:[item.higherPlayerId,item.lowerPlayerId].map(id=>state.finalHands.find(entry=>entry.playerId===id)).filter(Boolean),
      symbol:item.comparison===0?'＝':item.comparison<0?'＜':'＞',
      resultLabel:item.comparison===0?'平局 · 顺序正确':item.passed?'由弱到强 · 顺序正确':'后一位牌力更弱 · 顺序错误'
    })));
    const inspectedComparison=computed(()=>{
      const index=comparisonHover.value ?? comparisonFocus.value ?? comparisonPinned.value;
      return index===null?null:comparisonSteps.value.find(step=>step.index===index&&step.completed) || null;
    });
    const comparisonDetail=computed(()=>inspectedComparison.value&&window.SettlementDetails?window.SettlementDetails.describe(inspectedComparison.value,state.finalHands):null);
    const activeSettlementPlayers=computed(()=>presentation.value==='select'&&revealEntry.value?[revealEntry.value.playerId]:presentation.value==='compare'&&comparison.value?[comparison.value.higherPlayerId,comparison.value.lowerPlayerId]:[]);
    function toggleComparisonDetail(index){if(comparisonPinned.value===index){closeComparisonDetail();return;}comparisonPinned.value=index;}
    function hoverComparison(index){clearTimeout(detailCloseTimer);comparisonHover.value=index;}
    function keepComparisonDetail(){clearTimeout(detailCloseTimer);}
    function leaveComparisonDetail(){clearTimeout(detailCloseTimer);detailCloseTimer=setTimeout(()=>{comparisonHover.value=null;},350);}
    function closeComparisonDetail(){clearTimeout(detailCloseTimer);comparisonHover.value=null;comparisonFocus.value=null;comparisonPinned.value=null;}
    function closeSeatActions(){activeSeatAction.value=null;}
    // Capture before child click handlers (including .stop) so a different
    // control still closes the open overlay without consuming its action.
    function dismissTableOverlays(event){
      if(!inRoom.value)return;
      const target=event.target;
      if(!target?.closest?.('.room-chat'))chat.closeChat();
      if(!target?.closest?.('.seat-action-target,.seat-action-menu'))closeSeatActions();
    }
    function toggleSeatActions(id){
      if(!canOpenSeatActions.value||!state.players.some(player=>player.id===id&&player.id!==playerId.value))return;
      chat.closeChat();
      activeSeatAction.value=activeSeatAction.value===id?null:id;
    }
    function sendTomatoAndClose(id){
      if(!canSendTomato.value)return;
      primeTomatoSound();
      tomato.sendTomato(id);
      closeSeatActions();
    }
    function openMark(targetId){
      if(!targetId||targetId===playerId.value)return;
      if(!state.players.some(player=>player.id===targetId))return;
      closeSeatActions();chat.closeChat();
      if(!marks.openMark(targetId))return;
      focusBeforePanel=document.activeElement;panel.value='mark';notice.value='';
      nextTick(()=>document.querySelector('.modal input,.modal .modal-close')?.focus());
      tone('card');
    }
    function saveMark(){
      marks.saveMark();
      panel.value=null;
      nextTick(()=>focusBeforePanel?.focus?.());
      tone('card');
    }
    function clearMark(targetId){
      const target=targetId||marks.markTarget.value;
      if(!target)return;
      marks.clearMark(target);
      panel.value=null;
      nextTick(()=>focusBeforePanel?.focus?.());
      tone('card');
    }
    function privateGuessCards(targetId){return marks.guessCardsFor(targetId);}
    function privateGuessVisible(targetId){
      return role.value!=='SPECTATOR'&&presentation.value!=='table'&&privateGuessCards(targetId).length>0;
    }
    function hideHonorTip(){honorTip.value=null;}
    // Native title tooltips are slow and easy to miss. The honor board has
    // narrow name columns, so show an immediate, scaled tooltip for a name
    // that is actually shortened by ellipsis. Short names stay untouched.
    function showHonorTip(event,text){
      const element=event?.currentTarget;
      if(!element||!text){hideHonorTip();return;}
      if(element.scrollWidth<=element.clientWidth+1){hideHonorTip();return;}
      const canvas=element.closest?.('.game-canvas');
      if(!canvas){hideHonorTip();return;}
      const canvasRect=canvas.getBoundingClientRect();
      const scale=canvasRect.width/1200||1;
      const rect=element.getBoundingClientRect();
      const below=Boolean(element.classList?.contains('honor-name'));
      honorTip.value={text,below,x:Math.min(1030,Math.max(170,(rect.left+rect.width/2-canvasRect.left)/scale)),y:(below?rect.bottom-canvasRect.top:rect.top-canvasRect.top)/scale+(below?8:-8)};
    }
    function showFinalTable(){if(!isResult.value)return;hideHonorTip();closeComparisonDetail();presentation.value='table';}
    function showSettlementSummary(){if(!isResult.value)return;hideHonorTip();closeComparisonDetail();presentation.value='summary';}
    function finalHandFor(id){return state.finalHands.find(entry=>entry.playerId===id)||null;}
    // A spectator is granted a read-only table view by the server. Their
    // player snapshots include every player's hole cards, so expose those
    // cards to the seat renderer while keeping normal player views face-down
    // until the final table review/reveal.
    function opponentHoleCard(id,index){
      if(role.value==='SPECTATOR')return state.players.find(player=>player.id===id)?.holeCards?.[index]||null;
      return presentation.value==='table'?finalHandFor(id)?.holeCards?.[index]||null:null;
    }
    const historyLabel=computed(()=>({all:'历史公开',self:'历史仅自己可见',none:'隐藏历史'})[state.options?.historyVisibility]);
    const panelTitle=computed(()=>({create:'创建房间',join:'加入房间',rules:'玩法手册',settings:'游戏设置','room-settings':'房间设置',mark:'标记玩家',leave:'离开牌桌'})[panel.value]);
    const heroCards=[{rank:13,suit:'c'},{rank:14,suit:'h'},{rank:12,suit:'s'}];
    const rulePages=[
      {title:'游戏目标',topic:'目标',intro:'这是一款 2–8 人的合作游戏。每位玩家根据自己的手牌和公共牌，判断自己的牌力在全桌的排名。',items:[
        '默认使用 52 张扑克牌。房主开启“牌堆加入大小王”后为 54 张。手牌只对本人可见，公共牌所有人共用。',
        '有几名玩家，就有几枚硬币：1 号代表最强，2 号代表第二强，依此类推。观战者不占用硬币。',
        '没有下注或筹码输赢。全体玩家共同挑战：累计成功或失败达到房间设定的场次即结束整场，不要求连续。默认各 3 局。'
      ],note:'一局包括四轮选币和一次最终结算；一场游戏可以包含多局。创建房间时可选择 1–5 场或自定义场次。'},
      {title:'一局如何进行',topic:'流程',intro:'开局先发手牌，再摆出五张盖住的公共牌。公共牌按 3、1、1 张翻开，共有四轮选币。',table:{head:['阶段','可见牌','本轮操作'],rows:[
        ['发牌','每人 2 或 3 张手牌；公共牌全盖住','判断牌力，选硬币'],
        ['翻牌','翻开前 3 张公共牌','重新选硬币'],
        ['转牌','再翻开第 4 张公共牌','重新选硬币'],
        ['河牌','翻开第 5 张公共牌','选出最终排名硬币'],
        ['揭示与结算','依次展示玩家手牌与最大五张牌','按最后一轮硬币比较']
      ]},items:['每轮硬币分完后自动进入下一阶段。进入下一轮时硬币回到公共区，上一轮选择锁定。','前三轮的选择只是参考，只有河牌这一轮的硬币参与结算。'],note:'当前没有选币倒计时。发牌阶段不足五张牌，还不能组成完整牌型。'},
      {title:'拿取、归还与抢夺',topic:'硬币',intro:'每名玩家同时最多持有一枚硬币。硬币数字始终表示预测的排名。',table:{head:['点击的位置','会发生什么'],rows:[
        ['公共区硬币','你没有硬币时，可以拿到自己面前'],
        ['自己的硬币','归还到公共区，之后可以重新选'],
        ['其他玩家的硬币','抢到自己面前，对方变为未持币状态']
      ]},items:['已持币时不能直接点击公共区的另一枚来替换；其他公共硬币仍然可见。','已持币时抢夺别人的硬币，你原先的硬币会自动归还公共区。','同时争抢按服务器收到操作的先后顺序处理。每次操作以所有人同步后的归属为准。'],note:'所有玩家各持一枚、公共区为空时，本轮立即锁定。动画结束后进入下一阶段，不能再改上一轮的选择。'},
      {title:'如何组成最大牌组',topic:'组牌',intro:'系统按房间设置自动选出最大的五张牌，不需要玩家手动挑牌。房主可以设置 2 张或 3 张手牌，以及以下两种组牌方式。',items:[
        '任意组牌：从自己的手牌和已翻开的公共牌中任选五张。可以只用部分手牌，也可以完全不用手牌。',
        '手牌全部使用：2 张手牌必须再搭配 3 张公共牌；3 张手牌必须再搭配 2 张公共牌。系统只在符合条件的组合中选最大值。',
        '翻牌后，自己的牌区会出现“!”提示，可查看当前可见牌能组成的最大牌型。后续公共牌还可能改变它。'
      ],note:'例如，公共牌本身构成最佳五张牌时，“任意组牌”允许直接使用；“手牌全部使用”仍必须带上全部手牌。'},
      {title:'大小王规则',topic:'大小王',intro:'创建房间时可开启“牌堆加入大小王”，在原有 52 张牌中加入一张大王和一张小王。默认关闭。',items:[
        '大王可以替代任意点数的红桃或方块；小王可以替代任意点数的黑桃或梅花。两张王和普通牌一起洗牌，可能发到手牌，也可能出现在公共牌中。',
        '系统自动选择最强的合法替代方式，不需要手动指定。感叹号提示只使用你已知的牌；后续翻牌可能改变王的替代牌。',
        '公共牌中的同一张王按每名玩家的手牌分别计算，可以在不同玩家的最大牌组中替代不同的牌。',
        '一组五张牌中不能重复同一张点数与花色都相同的牌，不增加“五条”牌型。替代只针对这五张牌判断，不受其他玩家手牌影响。',
        '“必须使用全部手牌”也适用于王。结算和提示中，王会展示它替代的点数与花色，并保留大小王标记。'
      ],note:'例如：大王搭配红桃 10、J、Q、K，可以作为红桃 A 组成皇家同花顺；小王不能完成这组红桃同花顺。'},
      {title:'牌型与点数大小',topic:'牌型',intro:'先比较牌型，再比较组成牌的点数。下表由强到弱排列。',table:{head:['牌型','组成'],rows:[
        ['同花顺','五张同花色且连续；10、J、Q、K、A 为皇家同花顺'],['四条','四张同点数'],['葫芦','三张同点数，加一对'],['同花','五张同花色，不要求连续'],['顺子','五张连续点数，不要求同花色'],['三条','三张同点数'],['两对','两组不同点数的对子'],['一对','两张同点数'],['高牌','不构成以上牌型']
      ]},items:['通常 A 最大，接着是 K、Q、J、10…2。A 也可以组成 A–2–3–4–5，此时按 5 点顺子算；Q–K–A–2–3 不算顺子。','顺子、同花顺比较最高一张的点数；同花、高牌按五张牌点数从大到小逐张比较。','一对先比对子，两对先比大对再比小对。三条、四条先比相同点数的那组牌；以上仍相同时，再从大到小比较剩余牌（踢脚牌）。葫芦先比三条，再比对子。','花色不分高低。所有用于比较的点数都相同，算平局。'],note:'例如：双方都是一对 K，剩余牌分别为 A、9、3 和 Q、J、8，则带 A 的一方更大。'},
      {title:'最终顺序如何判定',topic:'结算',intro:'按硬币从大到小依次揭示。后出现的牌组必须比前一位更大或相等，才算顺序正确。',example:true,items:[
        '例如三人局：3 号高牌、2 号一对、1 号两对。先比较 3 与 2，再比较 2 与 1，两个比较都通过，本局成功。',
        '如果 2 号是一对，而 1 号是高牌，最后一步变弱，本局失败。',
        '平局通过；不要求每个人都严格大于前一位。N 名玩家共比较 N−1 次，即使前面失败也会比完全部相邻组合。'
      ],note:'一局只计一次成功或失败，不会因多处顺序错误而扣多次。揭示中会高亮系统选中的五张牌，再展示比较结果。'},
      {title:'下一局与房间设置',topic:'房间',intro:'普通结算后，全体玩家选择“下一局”才重新发牌，成功和失败次数继续累计。',items:[
        '累计成功或失败达到房间设定的场次后，整场结束。全员选择“再来一场”会将成功、失败计数归零。观战者不参与确认。',
        '历史硬币显示每个已完成轮次锁定的选择。房主可设为所有人可见、仅本人可见、全部隐藏；历史选择不能修改，也不计入结算。',
        '观战者只能查看公共信息；在最终揭示前不能看到玩家手牌，也不能拿取或抢夺硬币。',
        '房间聊天对同桌所有玩家和观战者公开。可发送文字和 emoji；Enter 发送，Shift+Enter 换行。',
        '当前版本中，开局后的玩家主动离开或掉线会结束房间，其他人返回主菜单。观战者离开不影响牌局。'
      ],note:'个人设置里的音效开关、各类音量、减少动态效果和演出速度只影响自己的观看体验，不改变游戏规则。'}
    ];
    const cardKey=c=>c.joker?`joker-${c.joker}`:`${c.rank}-${c.suit}`;
    const isChosen=(entry,card)=>entry.hand.cards.some(c=>cardKey(c)===cardKey(card));
    const cardHighlight=(hand,card)=>hand&&card&&Number.isInteger(hand.category)&&Highlights?Highlights.getHighlights(hand).find(item=>cardKey(item.card)===cardKey(card)):null;
    const timings=()=>prefs.pace==='relaxed'?{select:3000,compare:5600,gap:1000,hold:1700}:{select:2300,compare:4300,gap:800,hold:1200};
    const comparisonWaiters=new Set();
    const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const waitForComparison=ms=>state.comparisonSkip?Promise.resolve():new Promise(resolve=>{let timer;const finish=()=>{comparisonWaiters.delete(finish);clearTimeout(timer);resolve();};comparisonWaiters.add(finish);timer=setTimeout(finish,ms);});
    const live=epoch=>epoch===generation && inRoom.value;
    function notify(text,error=false){clearTimeout(noticeTimer);notice.value=text;noticeError.value=error;noticeTimer=setTimeout(()=>notice.value='',5000);}
    function unlock(){pending.value=false;pendingCommand=null;clearTimeout(pendingTimer);}
    function coinLocked(coin){const number=Number(coin);return pendingCoins.value.has(number)||animatingCoins.value.has(number);}
    function lockCoin(coin){
      const next=new Set(pendingCoins.value);
      next.add(Number(coin));
      pendingCoins.value=next;
    }
    function unlockCoin(coin){
      const next=new Set(pendingCoins.value);
      next.delete(Number(coin));
      pendingCoins.value=next;
      const timer=coinTimers.get(Number(coin));
      if(timer){clearTimeout(timer);coinTimers.delete(Number(coin));}
    }
    function clearPendingCoins(){
      for(const timer of coinTimers.values())clearTimeout(timer);
      coinTimers.clear();
      pendingCoins.value=new Set();
    }
    function lockAnimatingCoin(coin){const next=new Set(animatingCoins.value);next.add(Number(coin));animatingCoins.value=next;}
    function unlockAnimatingCoin(coin){const next=new Set(animatingCoins.value);next.delete(Number(coin));animatingCoins.value=next;}
    function syncRoomSettingsFromState(){
      const options=state.options||{};
      Object.assign(roomSettings,{
        handCardCount:options.handCardCount ?? 2,
        handUsageRule:options.handUsageRule ?? 'any',
        historyVisibility:options.historyVisibility ?? 'all',
        spectatorSlots:options.spectatorSlots ?? 2,
        includeJokers:options.includeJokers === true,
        seriesLength:Number.isInteger(options.seriesLength)?options.seriesLength:3
      });
      syncSeriesLengthControls();
    }
    function syncSeriesLengthControls(){
      const value=Number(roomSettings.seriesLength);
      if(SERIES_PRESETS.includes(value)){
        seriesLengthPreset.value=value;
        if(!Number.isInteger(customSeriesLength.value)||customSeriesLength.value<6)customSeriesLength.value=6;
      } else {
        seriesLengthPreset.value='custom';
        customSeriesLength.value=Number.isInteger(value)?value:6;
      }
    }
    function applySeriesLengthPreset(value){
      seriesLengthPreset.value=value;
      if(value==='custom'){
        const custom=Number(customSeriesLength.value);
        roomSettings.seriesLength=Number.isInteger(custom)?Math.min(MAX_SERIES_LENGTH,Math.max(6,custom)):6;
        customSeriesLength.value=roomSettings.seriesLength;
      } else {
        roomSettings.seriesLength=Number(value);
      }
    }
    function applyCustomSeriesLength(){
      const custom=Number.parseInt(String(customSeriesLength.value),10);
      const next=Number.isInteger(custom)?Math.min(MAX_SERIES_LENGTH,Math.max(6,custom)):6;
      customSeriesLength.value=next;
      if(seriesLengthPreset.value==='custom')roomSettings.seriesLength=next;
    }
    function volumePercent(key){return Math.round(clampVolume(prefs.volumes[key])*100);}
    function setVolume(key,value){prefs.volumes[key]=clampVolume(Number(value)/100,0);}
    const resultKey=snapshot=>snapshot.result?JSON.stringify([snapshot.roomId||roomId.value,snapshot.successCount,snapshot.failureCount,snapshot.finalHands,snapshot.result]):'';
    function applyLiveSkip(){
      if(!liveSkipState||liveSkipState.key!==resultKey(state))return;
      state.comparisonSkipVotes=[...liveSkipState.votes];
      state.comparisonSkip=liveSkipState.completed;
      if(pendingCommand==='SKIP_COMPARISON'&&state.comparisonSkipVotes.includes(playerId.value))unlock();
      // Every reveal wait is interruptible: unanimous skip jumps straight to
      // the result instead of finishing the hand-selection sequence.
      if(state.comparisonSkip)for(const finish of [...comparisonWaiters])finish();
    }
    function receiveSkipState(snapshot){
      const key=resultKey(snapshot);
      if(key&&retiredResultKeys.has(key))return false;
      if(key!==receivedResultKey){
        if(receivedResultKey)retiredResultKeys.add(receivedResultKey);
        receivedResultKey=key;
        liveSkipState=key?{key,votes:[],completed:false}:null;
      }
      if(liveSkipState){
        // Votes cannot be withdrawn within one result. Retain the latest votes
        // when older presentation snapshots eventually leave the queue.
        liveSkipState.votes=[...new Set([...liveSkipState.votes,...(snapshot.comparisonSkipVotes||[])])];
        liveSkipState.completed ||= Boolean(snapshot.comparisonSkip);
        applyLiveSkip();
      }
      return true;
    }
    function ensureAudioContext(){
      if(audioContext||!prefs.sound)return audioContext;
      try { audioContext=new (window.AudioContext||window.webkitAudioContext)(); } catch { audioContext=null; }
      return audioContext;
    }
    function primeTomatoSound(){
      if(!prefs.sound)return;
      ensureAudioContext();
      void tomatoSound.prime();
    }
    function tone(kind='coin') {
      if(!prefs.sound)return;
      try {
        ensureAudioContext();
        if(!audioContext)return;
        if(audioContext.state==='suspended')audioContext.resume();
        const t=audioContext.currentTime, oscillator=audioContext.createOscillator(), gain=audioContext.createGain();
        oscillator.type=kind==='card'?'sine':'triangle';oscillator.frequency.setValueAtTime(kind==='coin'?900:kind==='win'?660:350,t);
        oscillator.frequency.exponentialRampToValueAtTime(kind==='win'?880:240,t+.18);
        const peak=.035*clampVolume(prefs.volumes.master)*clampVolume(prefs.volumes.table);
        if(peak<=0)return;
        gain.gain.setValueAtTime(peak,t);gain.gain.exponentialRampToValueAtTime(.001,t+.24);
        oscillator.connect(gain).connect(audioContext.destination);oscillator.start(t);oscillator.stop(t+.25);
      } catch { /* Unsupported audio must never block game input. */ }
    }
    function previewSound(kind='coin'){
      if(kind==='throw'){primeTomatoSound();tomatoSound.playThrow();return;}
      if(kind==='impact'){primeTomatoSound();tomatoSound.playImpact();return;}
      tone(kind);
    }
    function openPanel(which){closeSeatActions();chat.closeChat();if(panel.value==='mark')marks.closeMark();focusBeforePanel=document.activeElement;panel.value=which;notice.value='';if(which==='rules')ruleStep.value=0;if(which==='create')syncSeriesLengthControls();nextTick(()=>document.querySelector('.modal input,.modal .modal-close')?.focus());tone('card');}
    function prepareRoomSettings(){
      if(!isHost.value)return;
      if(!roomSettingsEditable.value){notify('本局进行中，结算后可以修改房间设置',true);return;}
      syncRoomSettingsFromState();openPanel('room-settings');
    }
    function saveRoomSettings(){
      if(!isHost.value||!roomSettingsEditable.value)return;
      applyCustomSeriesLength();
      command('UPDATE_ROOM_OPTIONS',{options:{...roomSettings,seriesLength:roomSettings.seriesLength}});
      panel.value=null;
    }
    function closePanel(){if(pending.value&&!inRoom.value)return;if(panel.value==='mark')marks.closeMark();panel.value=null;nextTick(()=>focusBeforePanel?.focus?.());}
    function goRulePage(index){
      ruleStep.value=Math.max(0,Math.min(rulePages.length-1,index));
      nextTick(()=>{const body=document.querySelector('.rule-body');if(body)body.scrollTop=0;});
    }
    function ruleKey(event){
      if(panel.value!=='rules'||event.altKey||event.ctrlKey||event.metaKey)return;
      if(['ArrowLeft','ArrowUp','PageUp','ArrowRight','ArrowDown','PageDown'].includes(event.key)){
        event.preventDefault();goRulePage(ruleStep.value+(['ArrowLeft','ArrowUp','PageUp'].includes(event.key)?-1:1));
      }
    }
    function trapFocus(event){if(event.key==='Escape'){closeSeatActions();chat.closeChat();if(inspectedComparison.value){event.preventDefault();closeComparisonDetail();return;}}if(!panel.value||event.key!=='Tab')return;const elements=[...document.querySelectorAll('.modal button:not(:disabled),.modal input,.modal select,.modal textarea')];const first=elements[0],last=elements.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}}
    function resize(){scale.value=Math.min((window.innerWidth-12)/1200,(window.innerHeight-12)/760);fullscreen.value=Boolean(document.fullscreenElement);hideHonorTip();}
    async function toggleFullscreen(){try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();resize();}catch{notify('当前浏览器不支持全屏',true);}}
    function copyRoomLegacy(text){
      // HTTP origins do not expose Clipboard API. Keep this path synchronous
      // so the original click still grants permission for the copy operation.
      const focused=document.activeElement;
      const selection=window.getSelection?.();
      const ranges=selection?Array.from({length:selection.rangeCount},(_,i)=>selection.getRangeAt(i).cloneRange()):[];
      const inputSelection=focused&&typeof focused.selectionStart==='number'
        ? [focused.selectionStart,focused.selectionEnd,focused.selectionDirection] : null;
      const field=document.createElement('textarea');
      field.value=text;field.readOnly=true;field.tabIndex=-1;
      field.style.cssText='position:fixed;left:-9999px;top:0;width:1px;height:1px;font-size:16px;';
      try {
        document.body.appendChild(field);
        field.focus({preventScroll:true});field.select();field.setSelectionRange(0,text.length);
        return typeof document.execCommand==='function'&&document.execCommand('copy')===true;
      } catch { return false; }
      finally {
        field.remove();
        try {
          focused?.focus?.({preventScroll:true});
          if(inputSelection)focused.setSelectionRange(...inputSelection);
          else if(selection){selection.removeAllRanges();ranges.forEach(range=>selection.addRange(range));}
        } catch { /* Focus restoration is best effort and cannot undo a copy. */ }
      }
    }
    async function copyRoom(){
      const code=roomId.value;
      if(!code)return;
      let copied=false;
      if(window.isSecureContext&&typeof navigator.clipboard?.writeText==='function'){
        try {await navigator.clipboard.writeText(code);copied=true;}catch{/* Try the click-based fallback below. */}
      }
      if(!copied)copied=copyRoomLegacy(code);
      if(copied)notify('房间号已复制');
      else notify(`无法自动复制，请手动复制房间号：${code}`,true);
    }
    function resetRoom(text='',options={}){
      if(!options.keepMarks)marks.resetRoom();
      chat.resetChat();
      tomato.reset();
      tomatoSound.reset();
      resetMatchPointCues();
      closeSeatActions();
      hideHonorTip();
      completedComparisonCount.value=0;closeComparisonDetail();
      generation++;activeFlights.forEach(el=>el.remove());activeFlights.clear();coinFlights.clear();animatingCoins.value=new Set();unlock();clearPendingCoins();busy.value=false;inRoom.value=false;panel.value=null;presentation.value='idle';lastResultKey='';queue=Promise.resolve();Object.assign(state,freshState());roomId.value='';
      receivedResultKey='';liveSkipState=null;retiredResultKeys.clear();for(const finish of [...comparisonWaiters])finish();
      if(socket){socket.onclose=null;socket.close();socket=null;}connected.value=false;
      if(text)notify(text);
    }
    function command(type,extra={}) {
      const coin=Number(extra.coin);
      const coinMove=['MOVE_COIN','RETURN_COIN'].includes(type)&&Number.isInteger(coin);
      if(coinMove){
        if(!canAct.value||coinLocked(coin)||pendingCoins.value.size)return;
        if(type==='MOVE_COIN'&&!extra.fromPlayerId&&myCoin.value!==null)return;
      } else if(pending.value)return;
      if(!socket||socket.readyState!==WebSocket.OPEN){notify('连接已断开，请返回主菜单重新入座',true);return;}
      if(coinMove){
        lockCoin(coin);
        const timer=setTimeout(()=>{unlockCoin(coin);notify('操作等待超时，请检查连接',true);},8000);
        coinTimers.set(coin,timer);
      } else {
        pending.value=true;pendingCommand=type;pendingTimer=setTimeout(()=>{unlock();notify('操作等待超时，请检查连接',true);},8000);
      }
      socket.send(JSON.stringify({type,roomId:roomId.value,...extra}));
    }
    function connectAndSend(payload){
      if(pending.value)return;
      const nickname=name.value.trim();if(!nickname){notify('请先取一个昵称',true);return;}
      playerId.value=nickname;role.value=payload.role || 'PLAYER';pending.value=true;const serial=++socketSerial;
      if(socket){socket.onclose=null;socket.close();}
      const ws=new WebSocket(`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}`);socket=ws;
      pendingTimer=setTimeout(()=>{unlock();ws.close();notify('连接超时，请稍后再试',true);},8000);
      ws.onopen=()=>{if(serial!==socketSerial)return;connected.value=true;ws.send(JSON.stringify({...payload,playerId:nickname}));};
      ws.onmessage=event=>{
        if(serial!==socketSerial)return;
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(msg.type==='CHAT_MESSAGE'||msg.type==='CHAT_ERROR'){chat.handleChatMessage(msg);return;}
        if(msg.type==='TOMATO_THROW'){tomato.handleTomatoMessage(msg);return;}
        if(msg.type==='TOMATO_ERROR'){notify(msg.message||'番茄动作未发送',true);return;}
        if(msg.type==='ERROR'){unlock();clearPendingCoins();notify(translateError(msg.message),true);return;}
        if(msg.type==='ROOM_LEFT'||msg.type==='ROOM_ENDED'){resetRoom(msg.reason==='PLAYER_DISCONNECTED'?'有玩家断开连接，这桌已结束':'已回到主菜单');return;}
        if(msg.type==='ROOM_OPTIONS_UPDATED')notify('房间设置已更新');
        if(msg.state){
          // A vote is live room metadata, not another queued animation step.
          // Update its count immediately even while playReveal is awaiting.
          if(!receiveSkipState(msg.state))return;
          if(!inRoom.value){inRoom.value=true;panel.value=null;}roomId.value=msg.state.roomId || msg.roomId;chat.handleChatMessage(msg);const epoch=generation;queue=queue.then(()=>present(msg,epoch)).catch(error=>{busy.value=false;unlock();clearPendingCoins();notify('牌桌更新遇到问题，请重新入座',true);console.error(error);});
        }
      };
      ws.onerror=()=>{unlock();notify('暂时连接不上牌桌，请稍后重试',true);};
      ws.onclose=()=>{if(serial!==socketSerial)return;connected.value=false;unlock();if(inRoom.value)notify('连接已断开，可从右上角返回主菜单',true);};
    }
    function translateError(text){return ({'Room not found':'没有找到这个房间，请核对房间号','Game already started':'这桌已开局，可以选择观战','Spectator positions are full':'观战席已满','Player positions are full':'这桌已经坐满了，可以选择观战','Player already owns a coin':'先归还自己的硬币，再取公共硬币','Only host can start':'等待房主开始','At least two players are required':'还需要一位朋友入座','Player name is already in use':'这个昵称已被使用，请换一个','Coin selection is closed':'这一轮已经结束，请等待下一阶段','Invalid source player':'这枚硬币刚被拿走，请重新选择','Room options can only be changed between hands':'本局进行中，结算后可以修改房间设置','Series length can only change between series':'场次长度需要等整场结束后再改'})[text] || (/[\u4e00-\u9fff]/.test(text)?text:'操作未完成，请检查当前牌局状态。');}
    function createRoom(){applyCustomSeriesLength();tone('card');connectAndSend({type:'CREATE_ROOM',options:{...roomSettings}});}
    function joinRoom(){const code=joinCode.value.trim().toUpperCase();if(!/^[A-F0-9]{6}$/.test(code)){notify('请输入六位房间号',true);return;}tone('card');connectAndSend({type:'JOIN_ROOM',roomId:code,role:joinRole.value});}
    function requestLeave(){openPanel('leave');}
    function addBot(){if(canAddBot.value)command('ADD_BOT');}
    function removeBot(botId){if(isHost.value&&state.phase==='WAITING')command('REMOVE_BOT',{botId});}
    function leaveRoom(){if(!connected.value){resetRoom();return;}command('LEAVE_ROOM');}
    function takeCoin(coin){if(canTakeCoin.value&&!coinLocked(coin))command('MOVE_COIN',{coin});}
    function returnCoin(coin){if(canAct.value&&!coinLocked(coin))command('RETURN_COIN',{coin});}
    function stealCoin(coin,id){if(canAct.value&&!coinLocked(coin))command('MOVE_COIN',{coin,fromPlayerId:id});}
    function requestComparisonSkip(){if(canSkipComparison.value)command('SKIP_COMPARISON');}
    function captureCoins(){const map=new Map();document.querySelectorAll('[data-live-coin]').forEach(el=>map.set(Number(el.dataset.liveCoin),el.getBoundingClientRect()));return map;}
    function findCoinElement(coin){for(const el of document.querySelectorAll('[data-live-coin]'))if(Number(el.dataset.liveCoin)===coin)return el;return null;}
    function flyCoin(coin,from,to,element,epoch){
      if(!live(epoch)||prefs.reducedMotion||!from||!element||!to||!to.width||!from.width)return Promise.resolve();
      if(Math.hypot(from.x-to.x,from.y-to.y)<5)return Promise.resolve();
      const chip=document.createElement('img');chip.className='coin-flight';chip.src=Art.coinImage(coin);chip.alt='';chip.style.cssText=`left:${from.x}px;top:${from.y}px;width:${from.width}px;height:${from.height}px`;
      document.body.appendChild(chip);activeFlights.add(chip);element.classList.add('flight-hidden');
      const dx=to.x-from.x,dy=to.y-from.y,s=to.width/from.width;
      const anim=chip.animate([{transform:'translate(0,0) scale(1)'},{transform:`translate(${dx*.48}px,${dy*.48-35}px) scale(1.08)`,offset:.5},{transform:`translate(${dx}px,${dy}px) scale(${s})`}],{duration:900,easing:'cubic-bezier(.2,.65,.3,1)',fill:'forwards'});
      return anim.finished.catch(()=>{}).then(()=>{chip.remove();activeFlights.delete(chip);element.classList.remove('flight-hidden');element.classList.add('land');setTimeout(()=>element.classList.remove('land'),550);});
    }
    async function animateMoves(before,epoch){
      await nextTick();if(!live(epoch)||prefs.reducedMotion)return;
      const animations=[];
      for(const el of document.querySelectorAll('[data-live-coin]')){
        const coin=Number(el.dataset.liveCoin),from=before.get(coin),to=el.getBoundingClientRect();
        animations.push(flyCoin(coin,from,to,el,epoch));
      }
      await Promise.all(animations);
    }
    function startCoinFlight(coin,from,epoch){
      if(!from||prefs.reducedMotion)return Promise.resolve();
      const number=Number(coin),previous=coinFlights.get(number)||Promise.resolve();
      lockAnimatingCoin(number);
      const flight=previous.catch(()=>{}).then(()=>nextTick()).then(()=>{
        if(!live(epoch))return;
        const element=findCoinElement(coin);
        if(!element)return;
        return flyCoin(coin,from,element.getBoundingClientRect(),element,epoch);
      }).catch(()=>{});
      let settled;
      settled=flight.finally(()=>{
        if(coinFlights.get(number)===settled){coinFlights.delete(number);unlockAnimatingCoin(number);}
      });
      coinFlights.set(number,settled);
      return settled;
    }
    async function present(msg,epoch){
      if(!live(epoch))return;
      const next=msg.state,oldPhase=state.phase,stageChange=oldPhase!==next.phase;
      if(next.result&&retiredResultKeys.has(resultKey(next)))return;
      const before=captureCoins();
      // Capture the source before the snapshot changes the DOM. Stage changes
      // still use the blocking all-coin animation below so the final coin
      // lands before the table is replaced.
      const movingAction=msg.coinAction&&!stageChange?msg.coinAction:null;
      const movingFrom=movingAction?findCoinElement(movingAction.coin)?.getBoundingClientRect()||null:null;
      const tableBusy=Boolean(stageChange||next.result);
      if(tableBusy)busy.value=true;
      // The final coin must reach its player before a reset/reveal replaces the table.
      if(msg.coinAction&&stageChange&&COIN_PHASES.includes(oldPhase)){
        if(coinFlights.size)await Promise.all([...coinFlights.values()]);
        const action=msg.coinAction;
        state.players=state.players.map(p=>({...p,currentCoin:p.id===action.toPlayerId?action.coin:p.currentCoin===action.coin?null:p.currentCoin}));
        await animateMoves(before,epoch);tone('coin');await sleep(timings().hold);if(!live(epoch))return;
      }
      const newHand=next.phase==='ROUND_1_COINS'&&oldPhase!==next.phase;
      const incoming=liveSkipState?.key===resultKey(next)?{...next,comparisonSkip:liveSkipState.completed,comparisonSkipVotes:[...liveSkipState.votes]}:next;
      Object.assign(state,incoming);applyLiveSkip();
      if(msg.coinAction?.coin!=null)unlockCoin(msg.coinAction.coin);
      if(stageChange||next.result)clearPendingCoins();
      if(!['MOVE_COIN','RETURN_COIN'].includes(pendingCommand))unlock();
      if(!next.result){lastResultKey='';summaryIndex.value=0;completedComparisonCount.value=0;closeComparisonDetail();}
      // Every deciding hand evaluates the score again and restarts its cue from
      // the beginning: a tied match point, a win point or a loss point.
      if(newHand){
        presentation.value='deal';
        if(matchPointCue.value)playMatchPointCue();else stopMatchPointCues();
        await nextTick();tone('card');await sleep(prefs.reducedMotion?300:1600);
      }
      else if(movingAction){tone('coin');void startCoinFlight(movingAction.coin,movingFrom,epoch);}
      else if(stageChange&&!next.result&&COIN_PHASES.includes(next.phase)){tone('card');await sleep(prefs.reducedMotion?300:1450);}
      if(!live(epoch))return;
      if(next.result){
        const key=resultKey(next);
        if(key!==lastResultKey){lastResultKey=key;await playReveal(epoch);}
      } else presentation.value='idle';
      if(live(epoch)&&tableBusy)busy.value=false;
    }
    function finishReveal(){
      completedComparisonCount.value=state.result?.comparisons.length || 0;
      if(state.phase==='GAME_OVER')seriesTableMode.value='series';
      presentation.value='summary';tone(state.result?.success?'win':'card');
      // Cues are chosen only when the next hand is dealt; a finished series
      // still fades anything that is playing.
      if(state.phase==='GAME_OVER')stopMatchPointCues();
    }
    async function playReveal(epoch){
      completedComparisonCount.value=0;closeComparisonDetail();
      if(state.comparisonSkip){finishReveal();return;}
      presentation.value='hold';await waitForComparison(650);if(!live(epoch))return;
      if(state.comparisonSkip){finishReveal();return;}
      for(let i=0;i<sortedFinalHands.value.length;i++){
        revealIndex.value=i;selectionLit.value=false;presentation.value='select';tone('card');await waitForComparison(800);if(!live(epoch))return;
        if(state.comparisonSkip){finishReveal();return;}
        selectionLit.value=true;await waitForComparison(timings().select-800);if(!live(epoch))return;
        if(state.comparisonSkip){finishReveal();return;}
        presentation.value='gap';await waitForComparison(500);if(!live(epoch))return;
        if(state.comparisonSkip){finishReveal();return;}
      }
      for(let i=0;i<(state.result?.comparisons.length || 0);i++){
        if(state.comparisonSkip)break;
        compareIndex.value=i;verdictVisible.value=false;presentation.value='compare';await waitForComparison(1700);if(!live(epoch))return;
        if(state.comparisonSkip)break;
        verdictVisible.value=true;tone(comparison.value.passed?'win':'card');await waitForComparison(timings().compare-1700);if(!live(epoch))return;
        if(state.comparisonSkip)break;
        completedComparisonCount.value=i+1;
        presentation.value='gap';await waitForComparison(timings().gap);if(!live(epoch))return;
      }
      if(state.comparisonSkip){finishReveal();return;}
      finishReveal();
    }
    async function replayReveal(){if(busy.value)return;busy.value=true;const epoch=generation;await playReveal(epoch);if(live(epoch))busy.value=false;}
    watch([prefs,name],()=>{try{localStorage.setItem('poker.preferences.v2',JSON.stringify({...prefs,name:name.value,musicDefaultVersion:2}));}catch{}},{deep:true});
    watch(()=>prefs.sound,enabled=>{
      if(!enabled){tomatoSound.reset();stopMatchPointCues();return;}
      ensureAudioContext();
      void tomatoSound.preload();
    },{immediate:true});
    watch([()=>prefs.volumes.master,()=>prefs.volumes.music],()=>{for(const player of Object.values(cuePlayers))player.refreshVolume();});
    // Warm the cue that applies to the current score so the next deciding hand
    // starts on the beat. Repeated preloads are ignored by the module.
    watch(()=>[state.successCount,state.failureCount,state.phase,seriesLength.value,prefs.sound,inRoom.value],()=>{
      if(!inRoom.value||!prefs.sound)return;
      if(matchPointCue.value)cuePlayers[matchPointCue.value].preload();
    });
    watch([canOpenSeatActions,()=>state.players.map(player=>player.id)],()=>{if(!canOpenSeatActions.value||!state.players.some(player=>player.id===activeSeatAction.value))closeSeatActions();});
    watch(chat.chatOpen,opened=>{if(opened)closeSeatActions();});
    watch(seriesTableMode,hideHonorTip);
    watch(presentation,hideHonorTip);
    watch(()=>state.options,()=>{if(panel.value==='room-settings'||!inRoom.value)syncRoomSettingsFromState();},{deep:true});
    onMounted(()=>{resize();chat.loadChatStickers();window.addEventListener('resize',resize);document.addEventListener('fullscreenchange',resize);document.addEventListener('keydown',trapFocus);document.addEventListener('pointerdown',dismissTableOverlays,true);document.addEventListener('click',dismissTableOverlays,true);document.addEventListener('pointerup',unlockMatchPointCues,true);document.addEventListener('click',unlockMatchPointCues);document.addEventListener('change',unlockMatchPointCues);document.addEventListener('keydown',unlockMatchPointCues,true);document.getElementById('boot-status').hidden=true;});
    onBeforeUnmount(()=>{resetRoom('',{keepMarks:true});window.removeEventListener('resize',resize);document.removeEventListener('keydown',trapFocus);document.removeEventListener('fullscreenchange',resize);document.removeEventListener('pointerdown',dismissTableOverlays,true);document.removeEventListener('click',dismissTableOverlays,true);document.removeEventListener('pointerup',unlockMatchPointCues,true);document.removeEventListener('click',unlockMatchPointCues);document.removeEventListener('change',unlockMatchPointCues);document.removeEventListener('keydown',unlockMatchPointCues,true);});
  return {inRoom,panel,panelTitle,ruleStep,rulePages,goRulePage,ruleKey,prefs,roomSettings,seriesLengthPreset,customSeriesLength,seriesLengthPresets:SERIES_PRESETS,applySeriesLengthPreset,applyCustomSeriesLength,volumePercent,setVolume,name,joinCode,joinRole,playerId,role,roomId,connected,pending,busy,pendingCoins,coinLocked,fullscreen,state,scale,presentation,revealIndex,selectionLit,revealEntry,compareIndex,comparison,compareEntries,comparisonSymbol,verdictVisible,summaryIndex,summaryEntry,sortedFinalHands,denseSettlement,seriesHistory,seriesRows,lifetimeRows,podiumRows,restRows,seriesTableMode,honorTip,showHonorTip,hideHonorTip,comparisonSteps,completedComparisonCount,inspectedComparison,comparisonDetail,activeSettlementPlayers,comparisonHover,comparisonFocus,comparisonPinned,toggleComparisonDetail,hoverComparison,keepComparisonDetail,leaveComparisonDetail,closeComparisonDetail,showFinalTable,showSettlementSummary,finalHandFor,opponentHoleCard,displayedSuccessCount,displayedFailureCount,seriesLength,compactScorePips,roomSettingsEditable,canEditSeriesLength,roomSettingsHint,matchPointCue,playMatchPointCue,showSkipComparison,canSkipComparison,hasSkippedComparison,requestComparisonSkip,opponents,maxPlayers,emptySeatCount,compactSeats,bots,canAddBot,addBot,removeBot,myCoin,canAct,canTakeCoin,canSendTomato,activeSeatAction,toggleSeatActions,closeSeatActions,sendTomatoAndClose,availableCoins,communitySlots,handCount,historyLabel,confirmed,isHost,isResult,phases,phaseIndex,notice,noticeError,heroCards,openPanel,prepareRoomSettings,saveRoomSettings,closePanel,previewSound,toggleFullscreen,copyRoom,createRoom,joinRoom,command,requestLeave,leaveRoom,takeCoin,returnCoin,stealCoin,replayReveal,isChosen,cardHighlight,sendTomato:tomato.sendTomato,tomatoFlights:tomato.tomatoFlights,...marks,canOpenSeatActions,openMark,saveMark,clearMark,privateGuessCards,privateGuessVisible,...chat,...Art};
  }});
  app.component('chat-bubble',{props:['message','sticker','showAuthor'],template:`<transition name="chat-bubble" mode="out-in"><div v-if="message" :key="message.id" class="chat-bubble" :class="{sticker:Boolean(sticker)}" :data-speaker="message.playerId" :data-message-id="message.id" :aria-label="message.playerId+'的聊天气泡'"><small v-if="showAuthor" class="chat-bubble-author">{{message.playerId}} · 观战</small><p v-if="message.kind==='text'" class="chat-bubble-text">{{message.text}}</p><img v-else-if="sticker" class="chat-bubble-sticker" :src="sticker.src" :alt="sticker.label"><p v-else class="chat-bubble-text">表情包暂不可用</p></div></transition>`});
  app.component('playing-card',{props:['card','highlight'],template:`<span class="playing-card" :class="['playing-card',cardClasses]" :aria-label="card?art.cardText(card):'牌背'"><span class="flip-inner"><span class="card-back"><img :src="art.cardBack" alt=""></span><span class="card-front"><img v-if="card" :src="art.cardImage(card)" :alt="art.cardText(card)"></span></span></span>`,setup(props){const cardClasses=computed(()=>({ 'is-face':Boolean(props.card), 'hand-highlight':Boolean(props.highlight?.meta?.primary), 'hand-kicker':Boolean(props.highlight?.meta?.kicker), ['highlight-'+(props.highlight?.meta?.role||'none')]:Boolean(props.highlight) }));return {art:Art,cardClasses};}});
  app.config.errorHandler=error=>{console.error(error);const boot=document.getElementById('boot-status');if(boot&&!boot.hidden)boot.textContent='牌桌未能加载，请刷新页面。';};
  app.mount('#app');
})();
