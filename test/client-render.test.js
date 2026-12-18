const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Vue = require('vue');
const { compile } = require('@vue/compiler-dom');
const { renderToString } = require('@vue/server-renderer');
const Art = require('../public/tabletop-art');
const SettlementDetails = require('../public/settlement-details');
const HandHighlights = require('../public/hand-highlights');
const { findBestHand, compareHands, evaluateFiveCards } = require('../src/poker');
const RoomChat = require('../public/room-chat');
const TomatoInteractions = require('../public/tomato-interactions');
const TomatoSound = require('../public/tomato-sound');
const PlayerMarks = require('../public/player-marks');
const MatchPointMusic = require('../public/match-point-music');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const template = html.slice(html.indexOf('<div id="app"'), html.indexOf('<script src="/vendor'));
const render = new Function('Vue', compile(template, { mode: 'function', prefixIdentifiers: true }).code)(Vue);

async function renderScreen(configure = () => {}, timers = {setTimeout, clearTimeout}, environment = {}) {
  let root;
  const components = {};
  const script = fs.readFileSync(path.join(__dirname, '../public/game-client.js'), 'utf8');
  const context = {
    Vue: { ...Vue, createApp(options) {
      root = options;
      return { component(name, options) { components[name] = options; }, config: {}, mount() {} };
    } },
    window: { RoundTools:require('../public/round-tools'),RoundPanels:require('../public/round-panels'),TabletopArt: Art, SettlementDetails, HandHighlights, RoomChat, TomatoInteractions, TomatoSound, PlayerMarks, MatchPointMusic, matchMedia: () => ({ matches: false }) },
    document: { querySelector: () => null },
    localStorage: environment.localStorage || { getItem: () => null, setItem() {} },
    ...timers, console
  };
  Object.assign(context.window, environment.window);
  if(environment.document)context.document=environment.document;
  if(environment.navigator)context.navigator=environment.navigator;
  vm.runInNewContext(script, context);
  const app = Vue.createSSRApp({ render, setup() { const view = root.setup(); configure(view); return view; } });
  const warnings = [];
  app.config.warnHandler = warning => warnings.push(warning);
  for (const [name, options] of Object.entries(components)) app.component(name, options);
  const output = await renderToString(app);
  assert.deepEqual(warnings, []);
  return output;
}

test('actual Vue menu and settings templates render without missing bindings', async () => {
  const home = await renderScreen();
  assert.match(home, /CO-POKER/);
  assert.match(home, /德扑/);
  assert.match(home, /创建房间/);
  assert.match(home, /加入房间/);
  assert.doesNotMatch(home, /\{\{/);
  const settings = await renderScreen(v => { v.panel.value = 'settings'; });
  assert.match(settings, /role="dialog"/);
  assert.match(settings, /aria-label="游戏声音"/);
  assert.match(settings, /桌面音效/);
  assert.match(settings, /总音量/);
  assert.match(settings, /互动发出/);
  assert.match(settings, /互动落点/);
  assert.match(settings, /音乐/);
  assert.match(settings, /演出节奏/);
});

test('room chat renders text and emoji safely while table actions are busy', async () => {
  const content='<img src=x onerror=alert(1)> 大家好 😀';
  const output=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='A';v.roomId.value='ABC123';v.busy.value=true;v.pending.value=true;
    assert.equal(v.chatOpen.value,false,'a newly entered room keeps its chat collapsed');
    v.toggleChat();
    v.chatDraft.value='继续 👍';
    v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:1,playerId:'B',role:'PLAYER',kind:'text',text:content,timestamp:1,clientMessageId:'test-1'}});
    assert.equal(v.chatCanSend.value,true,'game action locks must not lock chat');
    assert.equal(v.pending.value,true,'chat must not acknowledge a game action');
  });
  assert.match(output,/aria-label="聊天消息"/);
  assert.match(output,/&lt;img src=x onerror=alert\(1\)&gt; 大家好 😀/);
  assert.doesNotMatch(output,/<img src=x/);
  assert.match(output,/选择 emoji/);
  const empty=await renderScreen(v=>{v.inRoom.value=true;v.toggleChat();v.chatPanel.value='stickers';});
  assert.match(empty,/暂无表情包/);
  const folded=await renderScreen(v=>{
    v.inRoom.value=true;v.roomId.value='ABC123';v.playerId.value='A';
    v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:1,playerId:'B',role:'SPECTATOR',kind:'text',text:'观战中',timestamp:1}});
    assert.equal(v.chatUnread.value,1);
  });
  assert.match(folded,/aria-label="打开房间聊天"/);
  assert.match(folded,/class="chat-unread">1</);
  assert.match(folded,/观战中/,'collapsed chat previews the latest message');
  assert.doesNotMatch(folded,/id="room-chat-panel"/);
});

test('host can render the post-round room rules panel', async () => {
  const view = await renderScreen(v => {
    v.inRoom.value = true;
    v.playerId.value = 'host';
    v.panel.value = 'room-settings';
    Object.assign(v.state, {phase:'GAME_OVER',hostId:'host',options:{handCardCount:2,handUsageRule:'any',historyVisibility:'all',spectatorSlots:2}});
  });
  assert.match(view, /下一场规则/);
  assert.match(view, /修改后，所有玩家需要重新确认下一场/);
  assert.match(view, /保存下一场规则/);
});

test('live chat bubbles follow the speaker in both player viewpoints and settlement order', async () => {
  const players=[{id:'A',currentCoin:1},{id:'B',currentCoin:2}];
  for(const viewer of ['A','B']){
    const other=viewer==='A'?'B':'A';
    const output=await renderScreen(v=>{
      v.inRoom.value=true;v.playerId.value=viewer;v.roomId.value='ABC123';
      v.state.players=players;v.state.phase='ROUND_1_COINS';v.chatOpen.value=false;
      for(const [index,playerId] of ['A','B'].entries())v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:index+1,playerId,role:'PLAYER',kind:'text',text:playerId+' 加油 👍'}});
    });
    assert.match(output,new RegExp('<article[^>]*data-player="'+other+'"[\\s\\S]*?data-speaker="'+other+'"'));
    assert.match(output,new RegExp('<div class="self-hand[^>]*>[\\s\\S]*?data-speaker="'+viewer+'"'));
    assert.equal((output.match(/class="chat-bubble"/g)||[]).length,2);
    assert.doesNotMatch(output,/id="room-chat-panel"/,'folding the log does not hide bubbles');
  }
  const result=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='丙';v.roomId.value='ABC123';v.presentation.value='summary';Object.assign(v.state,fivePlayerResult());
    for(const [i,p] of v.state.players.entries())v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:i+1,playerId:p.id,role:'PLAYER',kind:'text',text:'下一局一起加油'}});
  });
  const order=result.match(/<ol class="order-players">[\s\S]*?<\/ol>/)[0];
  assert.equal((order.match(/class="chat-bubble"/g)||[]).length,5);
  assert.equal((result.match(/class="chat-bubble"/g)||[]).length,5,'settlement has no duplicate bubbles at hidden seats');
});

test('sticker messages and bubbles use the larger sticker layout class', async () => {
  const output=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='A';v.roomId.value='ABC123';
    v.setChatStickers([{id:'wide',label:'宽图',src:'/stickers/wide.jpg',theme:'default',themeLabel:'默认'}]);
    v.chatOpen.value=true;
    v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:1,playerId:'A',role:'PLAYER',kind:'sticker',stickerId:'wide',timestamp:1}});
  });
  assert.match(output,/class="chat-message(?: own)? sticker"/);
  assert.match(output,/class="chat-bubble sticker"/);
  assert.match(output,/src="\/stickers\/wide.jpg"/);
});

test('bubble contents are plain text, history does not pop, and spectators retain attribution', async () => {
  const output=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='A';v.roomId.value='ABC123';v.state.players=[{id:'A'}];
    v.handleChatMessage({type:'ROOM_STATE',roomId:'ABC123',chatHistory:[{id:1,playerId:'A',role:'PLAYER',kind:'text',text:'旧消息'}]});
    assert.equal(v.chatBubbleFor('A'),null);
    v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:2,playerId:'A',role:'PLAYER',kind:'text',text:'<img src=x onerror=alert(1)> 😀'}});
    v.handleChatMessage({type:'CHAT_MESSAGE',roomId:'ABC123',message:{id:3,playerId:'观战者',role:'SPECTATOR',kind:'text',text:'加油'}});
  });
  assert.match(output,/<p class="chat-bubble-text">&lt;img src=x onerror=alert\(1\)&gt; 😀<\/p>/);
  assert.match(output,/class="chat-toggle"[^>]*>[\s\S]*class="chat-bubble-author">观战者 · 观战/);
  assert.doesNotMatch(output,/data-speaker="观战者"/);
  assert.doesNotMatch(output,/<img src=x/);
});

test('creating a room can choose a series length including a custom value', async () => {
  const creation=await renderScreen(v=>{
    v.panel.value='create';
    assert.equal(v.roomSettings.seriesLength,3);
    assert.equal(v.seriesLengthPreset.value,3);
    v.applySeriesLengthPreset(1);
    assert.equal(v.roomSettings.seriesLength,1);
    v.applySeriesLengthPreset('custom');
    v.customSeriesLength.value=8;
    v.applyCustomSeriesLength();
    assert.equal(v.roomSettings.seriesLength,8);
  });
  assert.match(creation,/aria-label="一局游戏长度"/);
  assert.match(creation,/先到 3 胜 \/ 3 负/);
  const custom=await renderScreen(v=>{
    v.panel.value='create';
    v.applySeriesLengthPreset('custom');
    v.customSeriesLength.value=12;
    v.applyCustomSeriesLength();
  });
  assert.match(custom,/aria-label="自定义累计场次"/);
});

test('joker rule is off by default, configurable at creation and retained in next-game settings', async () => {
  const creation=await renderScreen(v=>{v.panel.value='create';assert.equal(v.roomSettings.includeJokers,false);});
  assert.match(creation,/type="checkbox"[^>]*aria-label="牌堆加入大小王"/);
  assert.doesNotMatch(creation.match(/<input[^>]*aria-label="牌堆加入大小王"[^>]*>/)[0],/\bchecked\b/);
  const nextGame=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='A';
    Object.assign(v.state,{phase:'GAME_OVER',hostId:'A',options:{handCardCount:3,handUsageRule:'all-hole',historyVisibility:'all',spectatorSlots:2,includeJokers:true}});
    v.prepareRoomSettings();assert.equal(v.roomSettings.includeJokers,true);
  });
  assert.match(nextGame.match(/<input[^>]*aria-label="牌堆加入大小王"[^>]*>/)[0],/\bchecked\b/);
  const waiting=await renderScreen(v=>{v.inRoom.value=true;v.state.options.includeJokers=true;});
  assert.match(waiting,/含大小王 · 54 张/);
});

test('joker source identities survive replacement in selection, hints, summary and final table', async () => {
  const red={joker:'red'},black={joker:'black'};
  const board=[{rank:14,suit:'s'},{rank:14,suit:'d'},{rank:13,suit:'c'},{rank:3,suit:'h'},{rank:4,suit:'d'}];
  const best=findBestHand([red,black],board,'all-hole');
  assert.equal(best.category,7);
  const a={playerId:'A',coin:1,holeCards:[red,black],hand:best};
  const b={playerId:'B',coin:2,holeCards:[{rank:8,suit:'c'},{rank:9,suit:'c'}],hand:findBestHand([{rank:8,suit:'c'},{rank:9,suit:'c'}],board)};
  for(const stage of ['idle','select','compare','summary','table']){
    const output=await renderScreen(v=>{
      v.inRoom.value=true;v.playerId.value='A';v.presentation.value=stage;
      Object.assign(v.state,{phase:stage==='idle'?'ROUND_4_COINS':'SETTLEMENT',players:[{id:'A',currentCoin:1},{id:'B',currentCoin:2}],ownHoleCards:[red,black],communityCards:board,ownEstimatedHand:best,finalHands:[a,b],result:stage==='idle'?null:{success:true,comparisons:[{higherCoin:2,lowerCoin:1,higherPlayerId:'B',lowerPlayerId:'A',passed:true,comparison:-1}]}});
      v.summaryIndex.value=1;v.revealIndex.value=1;v.selectionLit.value=true;
      assert.equal(v.isChosen(a,red),true);assert.equal(v.isChosen(a,black),true);
      assert.equal(v.isChosen(a,{rank:14,suit:'h'}),false,'a simulated heart ace is still the red joker, not the physical ace');
      assert.equal(v.cardHighlight(best,red).meta.role,'quads');
      assert.equal(v.cardHighlight(best,black).card.joker,'black');
      assert.equal(v.cardHighlight(best,{rank:14,suit:'h'}),undefined);
    });
    assert.match(output,/aria-label="大王"/);assert.match(output,/aria-label="小王"/);
    assert.match(output,/大王（作 A♥）/);assert.match(output,/小王（作 A♣）/);
    assert.doesNotMatch(output,/undefined|\[object Object\]/);
  }
});

test('copying a room works on HTTP, restores focus, and reports unsupported clipboard honestly', async () => {
  for(const outcome of [true,false,'throw']){
    let view,field,selected,removed=false,restored=false;
    const environment={document:{
      activeElement:{focus(){restored=true;}},
      body:{appendChild(el){field=el;}},
      createElement(){return {style:{},focus(){},select(){},setSelectionRange(start,end){selected=[start,end];},remove(){removed=true;}};},
      execCommand(command){assert.equal(command,'copy');assert.equal(field.value,'ABC123');if(outcome==='throw')throw Error('blocked');return outcome;}
    }};
    await renderScreen(v=>{view=v;v.roomId.value='ABC123';},{setTimeout:()=>0,clearTimeout(){}},environment);
    await view.copyRoom();
    assert.equal(removed,true);assert.equal(restored,true);assert.deepEqual(selected,[0,6]);
    assert.equal(view.noticeError.value,outcome!==true);
    assert.match(view.notice.value,outcome===true?/房间号已复制/:/无法自动复制.*ABC123/);
  }
});

test('secure clipboard copies only the code and falls back after a rejected permission', async () => {
  for(const rejected of [false,true]){
    let view,copied,fallback=false;
    await renderScreen(v=>{view=v;v.roomId.value='DEF456';},{setTimeout:()=>0,clearTimeout(){}},{
      window:{isSecureContext:true},
      navigator:{clipboard:{async writeText(text){copied=text;if(rejected)throw Error('denied');}}},
      document:{body:{appendChild(){}},createElement(){return {style:{},focus(){},select(){},setSelectionRange(){},remove(){}};},execCommand(){fallback=true;return true;}}
    });
    await view.copyRoom();assert.equal(copied,'DEF456');assert.equal(fallback,rejected);assert.equal(view.noticeError.value,false);
  }
});

test('rulebook pages render with bounded previous/next and keyboard navigation', async () => {
  let pageCount;
  const first = await renderScreen(v => {
    v.panel.value = 'rules';
    pageCount = v.rulePages.length;
    v.goRulePage(-50);
    assert.equal(v.ruleStep.value, 0);
  });
  assert.match(first, /disabled[^>]*>← 上一页/);
  assert.doesNotMatch(first, /disabled[^>]*>下一页 →/);
  for (let i = 1; i < pageCount; i++) {
    const page = await renderScreen(v => {
      v.panel.value = 'rules';
      v.goRulePage(i - 1);
      let prevented = false;
      v.ruleKey({ key: 'PageDown', preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      assert.equal(v.ruleStep.value, i);
      v.ruleKey({ key: 'ArrowUp', preventDefault() {} });
      assert.equal(v.ruleStep.value, i - 1);
      v.goRulePage(i === pageCount - 1 ? 999 : i);
      assert.equal(v.ruleStep.value, i);
    });
    assert.match(page, /aria-label="规则正文"/);
    assert.match(page, new RegExp(`${i + 1} / ${pageCount}`));
    assert.doesNotMatch(page, /disabled[^>]*>← 上一页/);
    if (i === pageCount - 1) assert.match(page, /disabled[^>]*>下一页 →/);
  }
});

test('rulebook pages include visual guides for each topic', async () => {
  let pageCount;
  const visualCues = [
    ['目标', ['手牌', '公共牌', '全桌']],
    ['流程', ['发手牌', '公共牌 3 张', '公共牌第 4 张', '公共牌第 5 张']],
    ['硬币', ['公共硬币区', '归还', '抢夺']],
    ['组牌', ['手牌 + 5 张公共牌', '最大 5 张']],
    ['大小王', ['大王（红王）', '小王（黑王）', '红色花色', '黑色花色']],
    ['牌型', ['对子', '顺子', '同花顺']]
  ];
  for (let i = 0; i < 6; i++) {
    const page = await renderScreen(v => { v.panel.value='rules'; pageCount=v.rulePages.length; v.goRulePage(i); });
    assert.equal(pageCount, 8);
    const topic = visualCues[i][0];
    const start = page.indexOf(`class="rule-visual visual-${topic}"`);
    const end = page.indexOf('<p class="rule-intro"', start);
    assert.ok(start >= 0 && end > start, `${topic} page must render one complete visual guide`);
    const visual = page.slice(start, end);
    assert.match(visual, /aria-label="[^"]*[\u4e00-\u9fff]{2,}[^"]*"/, `${topic} visual needs a meaningful Chinese accessible label`);
    assert.doesNotMatch(visual, /aria-hidden="true"/, `${topic} visual label must be exposed to assistive technology`);
    for (const cue of visualCues[i][1]) assert.ok(visual.includes(cue), `${topic} visual should name the action “${cue}”`);
    assert.match(visual, /data:image\/svg\+xml/);
    assert.doesNotMatch(page, /\{\{|undefined|\[object Object\]/, 'rulebook pages have no unresolved Vue expressions');
  }
  for (let i = 6; i < 8; i++) {
    const page = await renderScreen(v => { v.panel.value='rules'; pageCount=v.rulePages.length; v.goRulePage(i); });
    assert.equal(pageCount, 8);
    assert.doesNotMatch(page, /class="rule-visual/);
  }
});

test('holding a coin keeps remaining public coins visible but disabled', async () => {
  const table = await renderScreen(v => {
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A';
    Object.assign(v.state, {phase:'ROUND_1_COINS',players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}],ownHoleCards:[{rank:14,suit:'s'},{rank:13,suit:'h'}]});
  });
  assert.match(table, /disabled aria-label="选择硬币 2"/);
  assert.match(table, /aria-label="归还硬币 1"/);
  assert.equal((table.match(/class="playing-card[^\"]*" aria-label="牌背"/g) || []).length, 7);
});

test('opponent seat actions stay hidden until the seat is opened', async () => {
  let view;
  const table = await renderScreen(v => {
    view = v;
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER'; v.roomId.value = 'ABC123';
    Object.assign(v.state, {phase:'ROUND_1_COINS',players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}]});
  });
  assert.doesNotMatch(table, /class="tomato-button"/);
  assert.doesNotMatch(table, /seat-action-menu/);
  assert.match(table, /打开 B 的互动动作/);
  assert.doesNotMatch(table, /打开 A 的互动动作/);
  view.toggleSeatActions('B');
  const opened = await renderScreen(v => {
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER'; v.roomId.value = 'ABC123';
    Object.assign(v.state, {phase:'ROUND_1_COINS',players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}]});
    v.toggleSeatActions('B');
  });
  assert.match(opened, /class="seat-action-menu"/);
  assert.match(opened, /aria-label="向 B 扔番茄"/);
  assert.match(opened, /扔番茄/);
  assert.match(opened, /向 B 扔鸡蛋/);
  assert.match(opened, /向 B 扔拖鞋/);
  assert.match(opened, /给 B 倒一杯卡布奇诺/);
  assert.equal((opened.match(/class="seat-action-item seat-effect"/g)||[]).length,4);
  assert.equal(view.activeSeatAction.value, 'B');
  view.toggleSeatActions('B');
  assert.equal(view.activeSeatAction.value, null, 'selecting the open seat closes its menu');
  view.toggleSeatActions('A');
  assert.equal(view.activeSeatAction.value, null, 'a player cannot target themself');
  view.toggleSeatActions('missing');
  assert.equal(view.activeSeatAction.value, null, 'a stale seat cannot be selected');
  view.toggleSeatActions('B');
  view.closeSeatActions();
  assert.equal(view.activeSeatAction.value, null, 'outside clicks can dismiss the open menu');
  view.connected.value = false;
  view.toggleSeatActions('B');
  assert.equal(view.activeSeatAction.value, null, 'disconnected clients cannot open an action menu');
  assert.equal(typeof view.sendTomato, 'function');
  assert.equal(view.sendTomato('A'), false);
});

test('eight-player table renders seven compact seats, eight coins and every action anchor', async () => {
  const ids=['A','B','C','D','E','F','G','H'];
  const table=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='A';v.role.value='PLAYER';v.roomId.value='ABC123';
    Object.assign(v.state,{phase:'ROUND_1_COINS',maxPlayers:8,players:ids.map(id=>({id,currentCoin:null})),ownHoleCards:[{rank:14,suit:'s'},{rank:13,suit:'h'}]});
    assert.equal(v.opponents.value.length,7);
    assert.equal(v.compactSeats.value,true);
    assert.equal(v.emptySeatCount.value,0);
    assert.equal(v.availableCoins.value.length,8);
  });
  assert.match(table,/class="opponents compact"/);
  assert.equal((table.match(/class="seat-action-target"/g)||[]).length,7,'each opponent keeps its own tomato action target');
  assert.equal((table.match(/aria-label="打开 [B-H] 的互动动作"/g)||[]).length,7);
  assert.equal((table.match(/aria-label="选择硬币 [1-8]"/g)||[]).length,8);
  assert.match(table,/aria-label="选择硬币 8"/);
  assert.match(table,/alt="硬币 8"/);
  assert.equal((table.match(/data-owner-anchor=/g)||[]).length,8,'seven opponents plus self keep coin anchors');
  assert.equal((table.match(/data-player=/g)||[]).length,8,'seven opponents plus self keep player anchors');
});

test('waiting room grows with the actual player count and keeps one invite slot', async () => {
  for (const count of [1,2,5,8]) {
    const players=Array.from({length:count},(_,index)=>({id:String.fromCharCode(65+index),currentCoin:null}));
    const waiting=await renderScreen(v=>{
      v.inRoom.value=true;v.playerId.value='A';v.roomId.value='ABC123';
      Object.assign(v.state,{phase:'WAITING',maxPlayers:8,players});
      assert.equal(v.emptySeatCount.value,count<8?1:0);
      assert.equal(v.compactSeats.value,count>=5);
      assert.equal(v.maxPlayers.value,8);
    });
    assert.match(waiting,new RegExp(`${count} \/ 8 已入座`));
    assert.equal((waiting.match(/class="seat empty-seat"/g)||[]).length,count<8?1:0);
    assert.equal((waiting.match(/class="opponents compact"/g)||[]).length,count>=5?1:0);
  }
});

test('host manages bots in the waiting room while bot seats look like every other seat', async () => {
  const players=[{id:'host',currentCoin:null},{id:'Robot Jack',currentCoin:null},{id:'Robot Sam',currentCoin:null}];
  const host=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='host';v.roomId.value='ABC123';
    Object.assign(v.state,{phase:'WAITING',hostId:'host',maxPlayers:8,players,bots:['Robot Jack','Robot Sam']});
    assert.equal(v.canAddBot.value,true);
    assert.equal(v.bots.value.length,2);
  });
  assert.match(host,/＋ 人机/);
  assert.match(host,/aria-label="移除 Robot Jack"/);
  const botSeat=host.match(/<article[^>]*data-player="Robot Jack"[\s\S]*?<\/article>/)[0];
  assert.doesNotMatch(botSeat,/AI|人机|机器人/,'the seat itself carries no bot marker');
  assert.match(botSeat,/class="avatar"/);

  const guest=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='guest';v.roomId.value='ABC123';
    Object.assign(v.state,{phase:'WAITING',hostId:'host',maxPlayers:8,players:players.concat([{id:'guest',currentCoin:null}]),bots:[]});
    assert.equal(v.canAddBot.value,false);
  });
  assert.doesNotMatch(guest,/＋ 人机/);
  assert.doesNotMatch(guest,/aria-label="移除 /);

  const live=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='host';v.roomId.value='ABC123';
    Object.assign(v.state,{phase:'ROUND_1_COINS',hostId:'host',maxPlayers:8,players,bots:['Robot Jack','Robot Sam']});
    assert.equal(v.canAddBot.value,false);
  });
  assert.doesNotMatch(live,/＋ 人机/,'bots are locked once the game starts');
});

test('a two-player game keeps a single normal-width opponent seat', async () => {
  const table=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='A';v.role.value='PLAYER';v.roomId.value='ABC123';
    Object.assign(v.state,{phase:'ROUND_1_COINS',maxPlayers:8,players:[{id:'A',currentCoin:null},{id:'B',currentCoin:null}]});
    assert.equal(v.emptySeatCount.value,0);
    assert.equal(v.compactSeats.value,false);
  });
  assert.doesNotMatch(table,/class="opponents compact"/);
  assert.equal((table.match(/class="seat empty-seat"/g)||[]).length,0);
  assert.equal((table.match(/data-player="B"/g)||[]).length,1);
});

test('spectators see every player\'s hole cards during live play while players keep them face-down', async () => {
  const players = [
    {id:'A', currentCoin:1, holeCards:[{rank:14,suit:'h'},{rank:13,suit:'c'}]},
    {id:'B', currentCoin:2, holeCards:[{rank:10,suit:'s'},{rank:9,suit:'d'}]}
  ];
  let spectatorView;
  const spectator = await renderScreen(v => {
    spectatorView = v;
    v.inRoom.value = true; v.connected.value = true; v.role.value = 'SPECTATOR'; v.playerId.value = 'watcher';
    Object.assign(v.state, {phase:'ROUND_2_COINS', players, communityCards:[{rank:2,suit:'c'},{rank:3,suit:'d'},{rank:4,suit:'h'}]});
  });
  assert.equal(spectatorView.canSendTomato.value, false, 'spectators cannot throw tomatoes');
  assert.equal(spectatorView.canOpenSeatActions.value, false, 'spectators cannot open the mark or tomato actions');
  assert.equal((spectator.match(/class="seat-cards spectator-reveal"/g) || []).length, 2);
  assert.match(spectator, /aria-label="A♥"/);
  assert.match(spectator, /aria-label="K♣"/);
  assert.match(spectator, /aria-label="10♠"/);
  assert.match(spectator, /aria-label="9♦"/);
  assert.doesNotMatch(spectator, /spectating player card placeholder/);

  const player = await renderScreen(v => {
    v.inRoom.value = true; v.connected.value = true; v.role.value = 'PLAYER'; v.playerId.value = 'watcher';
    Object.assign(v.state, {phase:'ROUND_2_COINS', players, communityCards:[{rank:2,suit:'c'},{rank:3,suit:'d'},{rank:4,suit:'h'}]});
  });
  assert.doesNotMatch(player, /class="seat-cards spectator-reveal"/);
  assert.equal((player.match(/class="playing-card[^\"]*" aria-label="牌背"/g) || []).length, 8);
});

test('own hand hint stays behind the exclamation hover and does not highlight the hand', async () => {
  const hand={category:1,categoryName:'一对',tiebreak:[9,14,13,11],cards:[{rank:9,suit:'s'},{rank:9,suit:'h'},{rank:14,suit:'d'},{rank:13,suit:'c'},{rank:11,suit:'s'}]};
  const table=await renderScreen(v=>{
    v.inRoom.value=true;v.connected.value=true;v.playerId.value='A';
    Object.assign(v.state,{phase:'ROUND_2_COINS',players:[{id:'A',currentCoin:null},{id:'B',currentCoin:null}],ownHoleCards:hand.cards.slice(0,2),ownEstimatedHand:hand});
  });
  assert.match(table,/查看当前最大牌型/);assert.match(table,/一对/);
  // The player's cards stay visually neutral during play. Highlighting is
  // reserved for the cards inside the hint popup shown on hover/focus.
  assert.equal((table.match(/highlight-pair/g)||[]).length,2);
  assert.match(table,/class="hint"/);
  assert.match(table,/class="hint-text"/);
});

test('result only renders a single stage with card images, never stacked result panels', async () => {
  const a = {playerId:'A',coin:2,holeCards:[{rank:2,suit:'s'},{rank:4,suit:'c'}],hand:{categoryName:'高牌',cards:[{rank:14,suit:'h'},{rank:13,suit:'c'},{rank:11,suit:'s'},{rank:9,suit:'c'},{rank:7,suit:'s'}]}};
  const b = {playerId:'B',coin:1,holeCards:[{rank:3,suit:'s'},{rank:5,suit:'c'}],hand:a.hand};
  for (const phase of ['select','compare','summary']) {
    const result = await renderScreen(v => {
      v.inRoom.value = true; v.playerId.value = 'A'; v.presentation.value = phase;
      Object.assign(v.state, {phase:'SETTLEMENT',players:[{id:'A',currentCoin:2},{id:'B',currentCoin:1}],finalHands:[a,b],result:{success:true,comparisons:[{higherCoin:2,lowerCoin:1,higherPlayerId:'A',lowerPlayerId:'B',passed:true,comparison:0}]}});
    });
    assert.equal((result.match(/class="stage-center/g)||[]).length,1,phase);
    assert.match(result,/data:image\/svg\+xml/);
    assert.doesNotMatch(result,/class="panel result"|class="panel reveal-panel"/);
  }
});

function playerResult(count = 5) {
  const cards=[{rank:14,suit:'h'},{rank:13,suit:'c'},{rank:11,suit:'s'},{rank:9,suit:'c'},{rank:7,suit:'s'}];
  const names=['甲','乙','丙','丁','戊','己','庚','辛'].slice(0,count);
  const hands=[
    {category:1,categoryName:'一对',tiebreak:[2,14,13,11]},
    {category:0,categoryName:'高牌',tiebreak:[14,13,11,9,7]},
    {category:2,categoryName:'两对',tiebreak:[3,2,14]},
    {category:2,categoryName:'两对',tiebreak:[3,2,14]},
    {category:4,categoryName:'顺子',tiebreak:[8]}
  ];
  const finalHands=names.map((playerId,index)=>{
    const template=hands[index] || {category:0,categoryName:'高牌',tiebreak:[14,13,11,9,7]};
    return {playerId,coin:count-index,holeCards:cards.slice(0,2),hand:{...template,cards}};
  });
  const comparisons=finalHands.slice(0,-1).map((entry,index)=>{
    const next=finalHands[index+1];
    const comparison=compareHands(entry.hand,next.hand);
    return {higherCoin:entry.coin,lowerCoin:next.coin,higherPlayerId:entry.playerId,lowerPlayerId:next.playerId,comparison,passed:comparison<=0};
  });
  return {phase:'SETTLEMENT',finalHands:[...finalHands].reverse(),players:finalHands.map(e=>({id:e.playerId,currentCoin:e.coin})),communityCards:cards,failureCount:1,successCount:0,result:{success:false,comparisons}};
}
function fivePlayerResult(){return playerResult(5);}

test('five-player settlement retains the full order and completed verdicts, with review details', async () => {
  const output=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='丙';v.presentation.value='compare';v.compareIndex.value=2;
    Object.assign(v.state,fivePlayerResult());v.completedComparisonCount.value=2;
    assert.deepEqual([...v.sortedFinalHands.value].map(e=>e.coin),[5,4,3,2,1]);
    assert.deepEqual([...v.comparisonSteps.value].map(e=>e.completed),[true,true,false,false]);
    v.comparisonHover.value=2;assert.equal(v.inspectedComparison.value,null,'unplayed comparison must not expose details');
    v.comparisonFocus.value=null;v.comparisonHover.value=0;
    assert.equal(v.comparisonDetail.value.verdict,'失败');
    assert.equal(v.displayedFailureCount.value,0,'current-round score stays hidden until the summary');
  });
  assert.match(output,/最终选币顺序/);
  assert.match(output,/硬币5与4：失败，查看详情/);
  assert.match(output,/硬币4与3：通过，查看详情/);
  assert.match(output,/硬币3与2：等待比较/);
  assert.match(output,/一对 ＞ 高牌/);
  assert.doesNotMatch(output,/aria-label="本局结算"/);
  const final=await renderScreen(v=>{
    v.inRoom.value=true;v.presentation.value='summary';Object.assign(v.state,fivePlayerResult());
    v.comparisonPinned.value=2;assert.equal(v.comparisonDetail.value.verdict,'平局通过');
    assert.equal(v.displayedFailureCount.value,1);
    v.closeComparisonDetail();assert.equal(v.inspectedComparison.value,null);
  });
  assert.match(final,/aria-label="本局结算"/);
  assert.equal((final.match(/class="comparison-marker complete/g)||[]).length,4);
});

test('game-over settlement sorts the series table and switches to lifetime totals', async () => {
  const scores = values => values.map(([playerId, correct, wrong]) => ({ playerId, correct, wrong }));
  const seriesHistory = [
    { round: 1, success: true, playerScores: scores([['A', 2, 0], ['B', 2, 0], ['C', 2, 0]]) },
    { round: 2, success: true, playerScores: scores([['A', 2, 0], ['B', 2, 0], ['C', 2, 0]]) },
    { round: 3, success: false, playerScores: scores([['A', 1, 1], ['B', 0, 2], ['C', 0, 2]]) },
    { round: 4, success: true, playerScores: scores([['A', 2, 0], ['B', 2, 0], ['C', 2, 0]]) },
    { round: 5, success: false, playerScores: scores([['A', 2, 0], ['B', 1, 1], ['C', 0, 2]]) }
  ];
  const lifetimeStats = [
    { playerId: 'A', correct: 9, wrong: 1 },
    { playerId: 'B', correct: 10, wrong: 1 },
    { playerId: 'C', correct: 6, wrong: 3 }
  ];
  const fixture = {
    phase: 'GAME_OVER', players: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
    seriesHistory, lifetimeStats, successCount: 3, failureCount: 2,
    result: { success: false, comparisons: [] }, finalHands: [], communityMatches: []
  };
  const output = await renderScreen(v => {
    v.inRoom.value = true; v.playerId.value = 'A'; v.presentation.value = 'summary';
    Object.assign(v.state, fixture);
    assert.deepEqual([...v.seriesRows.value].map(row => [row.playerId, row.correct, row.wrong]), [['A', 9, 1], ['B', 7, 3], ['C', 6, 4]]);
    assert.deepEqual([...v.lifetimeRows.value].map(row => row.playerId), ['B', 'A', 'C']);
  });
  assert.match(output, /class="summary-right series-board"/);
  assert.match(output, /本场每局正确与错误统计/);
  assert.match(output, /第1局/);
  assert.match(output, /第5局/);
  assert.equal((output.match(/class="series-round-score/g) || []).length, 15);
  assert.match(output, /series-round-score ok/);
  assert.match(output, /series-round-score mixed/);
  assert.match(output, /series-round-score bad/);
  assert.match(output, /2✓/);
  assert.match(output, /1✓/);
  assert.match(output, /1×/);
  assert.match(output, /2×/);
  const order = [...output.matchAll(/<td class="series-player"[^>]*>([^<]+)<\/td>/g)].map(match => match[1]);
  assert.deepEqual(order, ['A', 'B', 'C']);
  assert.equal((output.match(/class="series-player" tabindex="0"/g) || []).length, 3, 'truncated table names stay focusable');
  assert.match(output, /累计/);

  const lifetime = await renderScreen(v => {
    v.inRoom.value = true; v.playerId.value = 'A'; v.presentation.value = 'summary';
    v.seriesTableMode.value = 'lifetime';
    Object.assign(v.state, fixture);
  });
  assert.match(lifetime, /class="cumulative-honor"/);
  assert.doesNotMatch(lifetime, /房间荣誉榜|共 9 局/);
  assert.doesNotMatch(lifetime, /第1局/);
  assert.equal((lifetime.match(/class="podium-card/g) || []).length, 3);
  assert.equal((lifetime.match(/class="honor-row/g) || []).length, 0);
  const lifetimeOrder = [...lifetime.matchAll(/<strong class="podium-name"[^>]*>([^<]+)<\/strong>/g)].map(match => match[1]);
  assert.deepEqual(lifetimeOrder, ['B', 'A', 'C']);
  assert.equal((lifetime.match(/class="podium-name" tabindex="0"/g) || []).length, 3);
  assert.doesNotMatch(lifetime, /class="honor-name-tip"/, 'the tooltip only exists while hovering or focusing a shortened name');
});

test('honor name tooltips appear only for shortened names and follow the scaled table', async () => {
  let view;
  await renderScreen(v => {
    view = v;
    v.inRoom.value = true; v.playerId.value = 'A'; v.presentation.value = 'summary';
    Object.assign(v.state, { phase: 'GAME_OVER', players: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], seriesHistory: [{ round: 1, success: true, correctPlayerIds: ['A', 'B', 'C'] }], lifetimeStats: [{ playerId: 'A', correct: 1, wrong: 0 }, { playerId: 'B', correct: 0, wrong: 1 }, { playerId: 'C', correct: 0, wrong: 1 }], successCount: 3, failureCount: 0, result: { success: true, comparisons: [] }, finalHands: [] });
  });
  const canvas = { getBoundingClientRect: () => ({ left: 100, top: 50, width: 600, height: 380 }) };
  const shortened = { scrollWidth: 220, clientWidth: 80, closest: () => canvas, getBoundingClientRect: () => ({ left: 300, top: 200, width: 40, height: 18 }) };
  view.showHonorTip({ currentTarget: shortened }, '非常非常长的玩家名字');
  assert.equal(view.honorTip.value.text, '非常非常长的玩家名字');
  assert.equal(view.honorTip.value.x, 440);
  assert.equal(view.honorTip.value.y, 292);
  view.hideHonorTip();
  assert.equal(view.honorTip.value, null);
  const fitting = { scrollWidth: 80, clientWidth: 80, closest: () => canvas, getBoundingClientRect: () => ({ left: 300, top: 200, width: 40, height: 18 }) };
  view.showHonorTip({ currentTarget: fitting }, '短名');
  assert.equal(view.honorTip.value, null, 'names that already fit do not get a redundant tooltip');
});

test('settlement can hide the result to inspect the final table and restore it', async () => {
  let view;
  const fixture = fivePlayerResult();
  fixture.ownHoleCards = fixture.finalHands.find(entry => entry.playerId === '丙').holeCards.slice();
  const table = await renderScreen(v => {
    view = v;
    v.inRoom.value = true;
    v.playerId.value = '丙';
    v.presentation.value = 'table';
    Object.assign(v.state, fixture);
  });
  const summary = await renderScreen(v => {
    v.inRoom.value = true;
    v.playerId.value = '丙';
    v.presentation.value = 'summary';
    Object.assign(v.state, fixture);
  });
  assert.match(summary, /aria-label="查看牌桌"/);
  assert.doesNotMatch(summary, /重看比较|隐藏结算/);
  assert.equal((summary.match(/class="settlement-toggle"/g)||[]).length,1);
  assert.equal((table.match(/class="settlement-toggle"/g)||[]).length,1);
  assert.match(summary, /aria-label="本局结算"/);
  assert.match(table, /settlement-scene table-review/);
  assert.match(table, /aria-label="查看结算"/);
  assert.doesNotMatch(table, /最终选币顺序/);
  assert.match(table, /aria-label="A♥/);
  assert.match(table, /class="self-zone"/);
  view.showSettlementSummary();
  assert.equal(view.presentation.value, 'summary');
  view.showFinalTable();
  assert.equal(view.presentation.value, 'table');
  assert.equal(view.displayedFailureCount.value,fixture.failureCount,'reviewing the table must retain the settled score');
});

test('comparison playback completes every pair after a failure, then unlocks the summary; replay resets review state', async () => {
  let view,now=0,id=0;
  const scheduled=new Map();
  const timers={setTimeout(fn,ms){const key=++id;scheduled.set(key,{at:now+ms,fn});return key;},clearTimeout(key){scheduled.delete(key);}};
  await renderScreen(v=>{view=v;v.inRoom.value=true;v.presentation.value='summary';Object.assign(v.state,fivePlayerResult());v.comparisonPinned.value=0;},timers);
  const playback=view.replayReveal();
  assert.equal(view.completedComparisonCount.value,0);assert.equal(view.inspectedComparison.value,null);
  const completed=[];
  for(let guard=0;guard<100&&view.presentation.value!=='summary';guard++){
    const next=[...scheduled].sort((a,b)=>a[1].at-b[1].at)[0];assert.ok(next,'playback must schedule its next step');
    scheduled.delete(next[0]);now=next[1].at;next[1].fn();
    for(let n=0;n<5;n++)await Promise.resolve();
    if(view.presentation.value==='compare'){
      assert.equal(view.completedComparisonCount.value,view.compareIndex.value,'result marker must wait until animation ends');
      assert.equal(view.displayedFailureCount.value,0);
    }
    const count=view.completedComparisonCount.value;
    if(count&&completed.at(-1)!==count)completed.push(count);
  }
  await playback;
  assert.deepEqual(completed,[1,2,3,4]);assert.equal(view.presentation.value,'summary');assert.equal(view.busy.value,false);
  assert.equal(view.displayedFailureCount.value,1);
});

test('all-player comparison skip jumps straight to summary without reveal timers', async () => {
  let view;
  let scheduled = 0;
  const timers = {
    setTimeout() { scheduled += 1; return scheduled; },
    clearTimeout() {}
  };
  await renderScreen(v => {
    view = v;
    v.inRoom.value = true;
    v.presentation.value = 'summary';
    Object.assign(v.state, {...fivePlayerResult(), comparisonSkip: true});
  }, timers);
  await view.replayReveal();
  assert.equal(view.presentation.value, 'summary');
  assert.equal(view.completedComparisonCount.value, view.state.result.comparisons.length);
  assert.equal(scheduled, 0, 'a unanimous skip must not start the reveal sequence');
});

test('two to eight players show one icon-only review marker between each adjacent pair', async () => {
  for (let count=2;count<=8;count++) {
    const output=await renderScreen(v=>{
      v.inRoom.value=true;v.presentation.value='summary';
      Object.assign(v.state,playerResult(count));
    });
    const markers=[...output.matchAll(/<button class="comparison-marker[^>]*>([\s\S]*?)<\/button>/g)];
    assert.equal(markers.length,count-1);
    for(const [,body] of markers){
      assert.doesNotMatch(body,/<img|→|硬币/);
      assert.match(body,/>[✓×]<\/span>/);
    }
    assert.doesNotMatch(output,/class="order-arrow"|class="marker-coins"/);
  }
});

test('one persistent skip control stays outside every animation panel and displays the vote count', async () => {
  const base={phase:'SETTLEMENT',players:[{id:'A',currentCoin:2},{id:'B',currentCoin:1}],result:{success:false,comparisons:[{higherCoin:2,lowerCoin:1,higherPlayerId:'A',lowerPlayerId:'B',passed:false,comparison:1}]},finalHands:[]};
  for(const stage of ['hold','select','compare','gap']){
    const output=await renderScreen(v=>{v.inRoom.value=true;v.connected.value=true;v.role.value='PLAYER';v.playerId.value='A';v.presentation.value=stage;Object.assign(v.state,base);});
    assert.match(output,/跳过全部比较/);assert.match(output,/0\/2/);
    assert.equal((output.match(/class="skip-comparison"/g)||[]).length,1);
    for(const panel of output.matchAll(/<section[^>]*class="stage-center[^>]*>[\s\S]*?<\/section>/g))assert.doesNotMatch(panel[0],/skip-comparison/);
  }
  const voted=await renderScreen(v=>{v.inRoom.value=true;v.role.value='PLAYER';v.playerId.value='A';v.presentation.value='compare';Object.assign(v.state,{...base,comparisonSkipVotes:['A']});});
  assert.match(voted,/已选择跳过/);assert.match(voted,/1\/2/);
  for(const [role,stage] of [['SPECTATOR','compare'],['PLAYER','summary'],['PLAYER','table']]){
    const output=await renderScreen(v=>{v.inRoom.value=true;v.role.value=role;v.presentation.value=stage;Object.assign(v.state,base);});
    assert.doesNotMatch(output,/class="skip-comparison"/);
  }
});

test('private player marks render on the target card back only for their owner', async () => {
  const storageData = new Map();
  const storage = { getItem: key => storageData.get(key) ?? null, setItem: (key, value) => storageData.set(key, String(value)) };
  const base = v => {
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER'; v.roomId.value = 'ABC123';
    Object.assign(v.state, { phase:'ROUND_1_COINS', players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}], options:{handCardCount:2,handUsageRule:'any',includeJokers:false} });
  };
  const marked = await renderScreen(v => {
    base(v);
    assert.equal(v.openMark('B'), undefined);
    v.markDraft.category = '一对';
    assert.equal(v.toggleMarkCard({ rank: 14, suit: 's' }), true);
    v.saveMark();
  }, undefined, { localStorage: storage });
  const seatB = marked.match(/<article[^>]*data-player="B"[\s\S]*?<\/article>/)[0];
  assert.match(seatB, /class="[^"]*private-guess/);
  assert.doesNotMatch(seatB, /private-mark-tag/);
  assert.doesNotMatch(seatB, /我的标记/);
  assert.ok(storageData.get('poker.privateMarks.v1'), 'the mark is stored locally');

  const editor = await renderScreen(v => {
    base(v);
    v.openMark('B');
    v.markDraft.category = '一对';
  }, undefined, { localStorage: storage });
  assert.match(editor, /class="mark-player-name"[^>]*>B</);
  assert.doesNotMatch(editor, /备注|可能牌型|不选具体牌|mark-help/);
  assert.equal((editor.match(/class="mark-category-choice/g) || []).length, 9);
  assert.equal((editor.match(/class="mark-deck-card/g) || []).length, 52);
  assert.match(editor, /class="mark-selected-hand"/);
  assert.match(editor, /data-label="一对"/);
  assert.match(editor, /data-label="保存"/);
  assert.match(editor, /data-label="清除"/);

  const otherViewer = await renderScreen(v => {
    base(v); v.playerId.value = 'C';
  }, undefined, { localStorage: storage });
  const otherSeatB = otherViewer.match(/<article[^>]*data-player="B"[\s\S]*?<\/article>/)[0];
  assert.doesNotMatch(otherSeatB, /private-guess/);
  assert.doesNotMatch(otherSeatB, /我的标记/, 'marks are private to the viewer that made them');

  const revealed = await renderScreen(v => {
    base(v); v.presentation.value = 'table';
    v.state.finalHands = [{ playerId:'B', coin:2, holeCards:[{rank:14,suit:'h'},{rank:13,suit:'c'}], hand:{category:1,tiebreak:[14,13,9,5,3]} }];
  }, undefined, { localStorage: storage });
  const revealedSeatB = revealed.match(/<article[^>]*data-player="B"[\s\S]*?<\/article>/)[0];
  assert.doesNotMatch(revealedSeatB, /private-guess/, 'real cards take precedence over the guess');
  assert.doesNotMatch(revealedSeatB, /private-mark-tag/);
});


test('a category-only mark uses a pictogram instead of a text badge', async () => {
  const storageData = new Map();
  const storage = { getItem: key => storageData.get(key) ?? null, setItem: (key, value) => storageData.set(key, String(value)) };
  const output = await renderScreen(v => {
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER'; v.roomId.value = 'ABC124';
    Object.assign(v.state, { phase:'ROUND_1_COINS', players:[{id:'A',currentCoin:1},{id:'B',currentCoin:null}], options:{handCardCount:2,handUsageRule:'any',includeJokers:false} });
    v.openMark('B');
    v.markDraft.category = '一对';
    v.saveMark();
  }, undefined, { localStorage: storage });
  const seatB = output.match(/<article[^>]*data-player="B"[\s\S]*?<\/article>/)[0];
  assert.match(seatB, /class="private-mark-icon"/);
  assert.match(seatB, /<svg viewBox="0 0 24 24"/);
  assert.doesNotMatch(seatB, /private-guess/);
  assert.doesNotMatch(seatB, /private-mark-tag/);
});


test('the three match-point cues follow the series score', async () => {
  const plays = [];
  const stub = {
    create(options) {
      const key = options.src.includes('win-') ? 'win' : options.src.includes('lose-') ? 'lose' : 'tie';
      let playing = false;
      return {
        play() { playing = true; plays.push(key); return true; },
        stop() { playing = false; },
        reset() { playing = false; },
        preload() { return true; },
        refreshVolume() {},
        get playing() { return playing; }
      };
    },
    matchPointCue: MatchPointMusic.matchPointCue
  };
  let view;
  await renderScreen(v => {
    view = v;
    v.prefs.sound = true;
    v.state.phase = 'SETTLEMENT';
    v.state.options.seriesLength = 3;
    v.state.successCount = 1;
    v.state.failureCount = 2;
    assert.equal(v.matchPointCue.value, 'lose', 'one win from elimination uses the loss cue');
    assert.equal(v.playMatchPointCue(), true);
    v.state.successCount = 2;
    assert.equal(v.matchPointCue.value, 'tie', '2-2 in a first-to-three series is a tied match point');
    assert.equal(v.playMatchPointCue(), true);
    assert.equal(v.playMatchPointCue(), true, 'a running cue restarts from the beginning');
    v.state.failureCount = 1;
    assert.equal(v.matchPointCue.value, 'win', 'one win from the series uses the win cue');
    assert.equal(v.playMatchPointCue(), true);
    v.state.successCount = 1;
    v.state.failureCount = 1;
    assert.equal(v.matchPointCue.value, null, 'the middle of a series has no cue');
  }, { setTimeout, clearTimeout }, { window: { MatchPointMusic: stub } });
  assert.deepEqual(plays, ['lose', 'tie', 'tie', 'win']);
  assert.ok(view);
});

test('legacy music defaults migrate once to the quieter 10%', async () => {
  let legacy;
  await renderScreen(v => { legacy = v; }, undefined, { localStorage: { getItem: () => JSON.stringify({ sound: true, volumes: { music: 0.7 } }), setItem() {} } });
  assert.equal(legacy.prefs.volumes.music, 0.1, 'the v0.11.0 70% default migrates');
  let legacy30;
  await renderScreen(v => { legacy30 = v; }, undefined, { localStorage: { getItem: () => JSON.stringify({ volumes: { music: 0.3 } }), setItem() {} } });
  assert.equal(legacy30.prefs.volumes.music, 0.1, 'the v0.11.1 30% default migrates');
  let kept;
  await renderScreen(v => { kept = v; }, undefined, { localStorage: { getItem: () => JSON.stringify({ musicDefaultVersion: 2, volumes: { music: 0.3 } }), setItem() {} } });
  assert.equal(kept.prefs.volumes.music, 0.3, 'a value saved after the migration is preserved');
});

test('host can edit room settings in the lobby and between hands', async () => {
  let view;
  const between = await renderScreen(v => {
    view = v;
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER';
    Object.assign(v.state, { hostId:'A', phase:'SETTLEMENT', options:{handCardCount:2,handUsageRule:'any',historyVisibility:'all',spectatorSlots:2,includeJokers:false,seriesLength:3} });
    v.panel.value = 'room-settings';
  });
  assert.match(between, /aria-label="房间设置"/);
  assert.match(between, /下一局开始生效/);
  assert.match(between, /保存房间设置/);
  assert.equal(view.roomSettingsEditable.value, true);
  assert.equal(view.canEditSeriesLength.value, false, 'the series target stays frozen mid-series');

  let lobbyView;
  const lobby = await renderScreen(v => {
    lobbyView = v;
    v.inRoom.value = true; v.connected.value = true; v.playerId.value = 'A'; v.role.value = 'PLAYER';
    Object.assign(v.state, { hostId:'A', phase:'WAITING', options:{handCardCount:2,handUsageRule:'any',historyVisibility:'all',spectatorSlots:2,includeJokers:false,seriesLength:3} });
    v.panel.value = 'room-settings';
  });
  assert.match(lobby, /从本场开始生效/);
  assert.equal(lobbyView.canEditSeriesLength.value, true, 'the lobby may set the series target');
});

test('next-series settings do not change the just-finished win or its hand size',async()=>{
  const output=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='甲';v.presentation.value='summary';
    Object.assign(v.state,playerResult(2),{
      phase:'GAME_OVER',successCount:1,failureCount:0,result:{success:true,comparisons:[]},
      handOptions:{seriesLength:1,handCardCount:3,historyVisibility:'none'},
      options:{seriesLength:5,handCardCount:2,historyVisibility:'all'}
    });
    assert.equal(v.handCount.value,3);assert.equal(v.seriesLength.value,1);
  });
  assert.match(output,/本场胜利/);assert.doesNotMatch(output,/本场失败/);
});

test('an eight-seat failure lists inverted pairs and groups ties in the actual strength order',async()=>{
  let view;
  const output=await renderScreen(v=>{
    view=v;v.inRoom.value=true;v.playerId.value='甲';v.presentation.value='summary';
    Object.assign(v.state,playerResult(8));
  });
  assert.match(output,/2 处排反/);
  assert.match(output,/class="hand-comparison resolved incorrect"/);
  assert.match(output,/aria-label="下一处 1\/2"/);
  assert.deepEqual(view.actualOrder.value.map(i=>[i.relation,i.coin]),[
    ['',7],['=',3],['=',2],['=',1],['＜',8],['＜',6],['=',5],['＜',4]
  ]);
  view.changeReview(1);assert.equal(view.reviewStep.value.higherCoin,4);
  view.toggleComparisonDetail(view.reviewStep.value.index);
  assert.match(view.comparisonDetail.value.reason,/顺子 ＞ 高牌/);
  view.changeReview(1);assert.equal(view.reviewStep.value.higherCoin,8);
  assert.equal(view.comparisonDetail.value,null);
});

test('the summary focuses on one pair and the order follows both the arrows and enlarged comparisons',async()=>{
  let view;
  const output=await renderScreen(v=>{
    view=v;v.inRoom.value=true;v.presentation.value='summary';
    Object.assign(v.state,playerResult(8));
    v.changeReview(1);
  });
  assert.match(output,/class="[^"]*pair-summary/);
  assert.match(output,/最佳五张/);
  assert.doesNotMatch(output,/class="five-cards"|class="summary-tabs"|悬停或点击/);
  assert.equal((output.match(/class="pair-cards"/g)||[]).length,2);
  assert.equal((output.match(/class="compared"/g)||[]).length,2);
  assert.equal(view.reviewedStep.value.higherCoin,4);
  view.hoverComparison(1);
  assert.equal(view.reviewedStep.value.higherCoin,7);
  view.closeComparisonDetail();
  assert.equal(view.reviewedStep.value.higherCoin,4);
  view.showFinalTable();
  assert.equal(view.reviewedStep.value,null);
  view.showSettlementSummary();
  assert.equal(view.reviewedStep.value.higherCoin,4);
});

test('players and spectators can inspect a single best hand without changing the selected comparison',async()=>{
  for(const role of ['PLAYER','SPECTATOR']){
    const html=await renderScreen(v=>{
      v.inRoom.value=true;v.role.value=role;v.presentation.value='summary';
      Object.assign(v.state,playerResult(8));
      v.changeReview(1);
      v.openPanel('best');v.summaryIndex.value=2;
      assert.equal(v.summaryEntry.value.playerId,'丙');
      assert.equal(v.reviewStep.value.higherCoin,4);
    });
    const dialog=html.split('role="dialog"')[1];
    assert.match(dialog,/aria-label="最佳五张"/);
    assert.equal((dialog.match(/的最大牌组/g)||[]).length,8);
    assert.match(dialog,/aria-pressed="true" aria-label="查看 丙 的最大牌组"/);
    assert.equal((dialog.match(/class="playing-card/g)||[]).length,5);
  }
});

test('a failed deal can contain correct, tied and inverted replay pairs without changing its score',async()=>{
  for(const [i,label,style] of [[0,'× 本组排反','miss'],[1,'✓ 本组正确','hit'],[2,'✓ 本组平局','hit']]){
    const html=await renderScreen(v=>{
      v.inRoom.value=true;v.presentation.value='summary';
      Object.assign(v.state,fivePlayerResult());
      v.extras.replay();v.extras.selectStage(5);
      v.extras.pair=i;
    });
    const replay=html.split('aria-label="牌局复盘"')[1];
    assert.match(replay,new RegExp('class="round-outcome '+style+'" role="status">'+label+'<'));
    assert.match(replay,/class="replay-score"><span>本局失败<\/span><span>0 胜 · 1 负/);
    assert.match(replay,/硬币 3 与 2，平局/);
    assert.doesNotMatch(replay,/× 顺序排反/);
  }
});

test('the reveal and the enlarged review both light just the two deciding kickers in the verdict color',async()=>{
  const snapshot=(a,b)=>{
    const hands=[a,b].map((kicker,i)=>{
      const cards=[13,13,8,8,kicker].map((rank,j)=>({rank,suit:'shcds'[j]}));
      return {playerId:['A','B'][i],coin:2-i,hand:evaluateFiveCards(cards),holeCards:cards.slice(-2)};
    });
    const comparison=compareHands(hands[0].hand,hands[1].hand);
    return {phase:'SETTLEMENT',finalHands:hands,players:hands.map(h=>({id:h.playerId,currentCoin:h.coin})),
      result:{success:comparison<=0,comparisons:[{higherCoin:2,lowerCoin:1,higherPlayerId:'A',lowerPlayerId:'B',comparison,passed:comparison<=0}]}};
  };
  for(const [a,b,verdict,ranks] of [[10,11,'correct',['10','J']],[11,10,'incorrect',['J','10']],[11,11,'correct tied',[]]]){
    for(const stage of ['compare','summary','detail']){
      const output=await renderScreen(v=>{
        v.inRoom.value=true;v.playerId.value='A';
        v.presentation.value=stage==='compare'?'compare':'summary';
        Object.assign(v.state,snapshot(a,b));
        v.verdictVisible.value=true;
        if(stage==='detail')v.toggleComparisonDetail(0);
      });
      const count=stage==='detail'?2:1;
      assert.equal(output.split('class="hand-comparison resolved '+verdict+'"').length-1,count);
      assert.deepEqual([...output.matchAll(/data-rank="([^"]+)"/g)].map(m=>m[1]),Array(count).fill(ranks).flat());
      assert.equal((output.match(/\bdecisive\b/g)||[]).length,(a===b?10:2)*count);
      assert.doesNotMatch(output,/class="failure-copy"|class="compare-reason"/);
    }
  }
  const unrevealed=await renderScreen(v=>{
    v.inRoom.value=true;v.playerId.value='A';v.presentation.value='compare';Object.assign(v.state,snapshot(10,11));
  });
  assert.doesNotMatch(unrevealed,/data-rank=|\bdecisive\b|hand-comparison resolved/);
});

test('the rulebook describes spectators, comparison colors, and the separate skip controls',async()=>{
  const room=await renderScreen(v=>{v.panel.value='rules';v.goRulePage(7);});
  assert.match(room,/观战者能看全桌手牌.*也能发消息/);
  assert.match(room,/5 分钟/);
  const reveal=await renderScreen(v=>{v.panel.value='rules';v.goRulePage(6);});
  assert.match(reveal,/绿色 ✓.*红色 ×/);
  assert.match(reveal,/只跳过自己的动画/);
});

test('practice is local, supports retry, and shows only the deciding cards in green or red', async () => {
  const run = (v, choice) => {
    v.extras.practice();
    for (const n of [2,2,1,1,2,choice]) v.extras.choose(n);
    assert.equal(v.inRoom.value,false);
    assert.equal(v.extras.lesson.detail.passed,choice===2);
  };
  const fail = await renderScreen(v=>run(v,1));
  assert.match(fail,/hand-comparison resolved incorrect/);
  assert.equal((fail.match(/data-rank="(10|J)"/g)||[]).length,2);
  assert.match(fail,/重选硬币/);
  const pass = await renderScreen(v=>{
    run(v,1);
    v.extras.practice(true);
    assert.equal(v.extras.practiceStep,5);
    v.extras.choose(2);
  });
  assert.match(pass,/hand-comparison resolved correct/);
  assert.equal((pass.match(/data-rank="(10|J)"/g)||[]).length,2);
});

test('invitation panel preselects an open role and offers no links for full seats',async()=>{
  const browser = {location:{href:'http://127.0.0.1:3000/?key=hidden',hostname:'127.0.0.1'},qrcode:require('qrcode-generator')};
  const invite = (v, spectators) => {
    v.inRoom.value=true;
    v.roomId.value='123ABC';
    v.state.options.spectatorSlots=1;
    v.state.phase='ROUND_1_COINS';
    v.state.spectators=spectators;
    v.extras.invite();
  };
  const open = await renderScreen(v=>invite(v,[]),undefined,{window:browser});
  assert.match(open,/room=123ABC&amp;role=SPECTATOR/);
  assert.match(open,/观战邀请二维码/);
  assert.match(open,/本机地址/);
  assert.doesNotMatch(open,/key=hidden|复制玩家链接/);
  const full = await renderScreen(v=>invite(v,['s']),undefined,{window:browser});
  assert.match(full,/暂无空位/);
  assert.doesNotMatch(full,/邀请二维码|复制观战链接/);
});

test('guess review keeps all marked teammates and both card columns in one focusable list',async()=>{
  for(const count of [4,8]){
    const result={...playerResult(count),roundId:4,lastHandId:4};
    const html=await renderScreen(v=>{
      v.inRoom.value=true;v.connected.value=true;v.playerId.value='甲';v.roomId.value='ABC123';
      Object.assign(v.state,{phase:'ROUND_4_COINS',players:result.players,options:{...v.state.options,handCardCount:3}});
      for(const entry of result.finalHands){
        entry.holeCards=['s','d','h'].map(suit=>({rank:entry.coin+1,suit}));
        if(entry.playerId==='甲')continue;
        v.openMark(entry.playerId);
        v.markDraft.category='三条';
        for(const card of entry.holeCards)v.toggleMarkCard(card);
        v.saveMark();
      }
      Object.assign(v.state,result);
      v.presentation.value='summary';
      v.extras.sync(result,false);
      v.extras.replay();
      v.extras.seeGuesses=true;
    });
    const list=html.match(/<section class="guess-rows"[^>]*tabindex="0"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(list);
    assert.match(list,/class="guess-labels".*队友.*我的猜牌.*实际手牌/);
    assert.equal((list.match(/class="guess-row"/g)||[]).length,count-1);
    assert.equal((list.match(/class="playing-card/g)||[]).length,(count-1)*6);
    assert.doesNotMatch(list,/仅自己可见|guess-stats/);
  }
});

test('eight-seat replay stage switching keeps live scores intact and only offers guesses to players',async()=>{
  for (const stage of [0,1,2,3,4,5]) {
    const html=await renderScreen(v=>{
      v.inRoom.value=true;v.playerId.value='甲';v.presentation.value='summary';
      Object.assign(v.state,playerResult(8));
      v.extras.replay();
      v.extras.selectStage(stage);
      assert.equal(v.presentation.value,'summary');
      assert.equal(v.state.failureCount,1);
    });
    const replay = html.split('aria-label="牌局复盘"')[1];
    assert.match(replay,/我的猜牌/);
    assert.equal((replay.match(/class="replay-best"/g)||[]).length,stage===4?8:0);
    if(stage===5) {
      assert.match(replay,/hand-comparison resolved incorrect/);
      assert.match(replay,/相邻比较/);
    }
  }
  const watcher=await renderScreen(v=>{
    v.inRoom.value=true;v.role.value='SPECTATOR';v.presentation.value='summary';
    Object.assign(v.state,playerResult(8));v.extras.replay();
  });
  assert.doesNotMatch(watcher,/我的猜牌/);
});
