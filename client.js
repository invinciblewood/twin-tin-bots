"use strict";

class OnlineApp {
  constructor(){
    this.socket=null;
    this.game=null;
    this.room=null;
    this.side=null;
    this.choiceId=null;
  }

  start(){
    document.getElementById('btn-single').onclick=()=>this.startSingle(false);
    document.getElementById('btn-hotseat').onclick=()=>this.startSingle(true);
    document.getElementById('btn-create').onclick=()=>this.connect('create');
    document.getElementById('btn-join').onclick=()=>this.connect('join');
    document.getElementById('room-input').addEventListener('input',e=>{
      e.target.value=e.target.value.replace(/\D/g,'').slice(0,6);
    });
    document.getElementById('room-input').addEventListener('keydown',e=>{
      if(e.key==='Enter') this.connect('join');
    });
    if(!/^https?:$/.test(location.protocol)){
      document.getElementById('btn-create').disabled=true;
      document.getElementById('btn-join').disabled=true;
      this.setStatus('当前为本地文件模式：可直接单人对 AI；联机请使用部署网址。');
    }
  }

  setStatus(text,bad=false){
    const el=document.getElementById('online-status');
    el.textContent=text;
    el.style.color=bad?'var(--bad)':'var(--muted)';
  }

  setFormDisabled(disabled){
    document.getElementById('btn-create').disabled=disabled;
    document.getElementById('btn-join').disabled=disabled;
    document.getElementById('room-input').disabled=disabled;
  }

  startSingle(hotseat){
    if(this.socket){ const ws=this.socket; this.socket=null; ws.close(); }
    this.game=null; this.room=null; this.side=null; this.choiceId=null;
    document.getElementById('modal-online').classList.remove('show');
    document.getElementById('modal-over').classList.remove('show');
    document.getElementById('modal-forced').classList.remove('show');
    document.getElementById('spawn-hint').classList.remove('show');
    document.querySelectorAll('.spawn-marker').forEach(el=>el.remove());
    document.getElementById('room-info').style.display='none';
    document.getElementById('mode-info').textContent=hotseat?'同屏双人 · 蓝红轮流操作':'单人对 AI · 你控制蓝方';
    document.getElementById('log').innerHTML='';
    document.getElementById('board').innerHTML='';
    const game=new Game();
    if(hotseat) game.hotseat=true;
    this.game=game; window.GAME=game;
    game.init();
  }

  connect(mode){
    if(!/^https?:$/.test(location.protocol)) return;
    const room=document.getElementById('room-input').value.trim();
    if(mode==='join'&&!/^\d{6}$/.test(room)){
      this.setStatus('请输入完整的 6 位数字房间码。',true); return;
    }
    if(this.socket){ const old=this.socket; this.socket=null; old.close(); }
    this.setFormDisabled(true);
    this.setStatus(mode==='create'?'正在创建房间…':'正在加入房间…');
    const scheme=location.protocol==='https:'?'wss':'ws';
    const ws=new WebSocket(`${scheme}://${location.host}`);
    this.socket=ws;
    ws.onopen=()=>{
      const reconnect=mode==='join'&&this.room===room&&this.side;
      this.send(mode==='create'?{type:'create'}:{type:'join',room,...(reconnect?{side:this.side}:{})});
    };
    ws.onmessage=e=>{
      let msg;
      try{ msg=JSON.parse(e.data); }catch(_){ return; }
      this.handleMessage(msg);
    };
    ws.onerror=()=>{
      if(this.socket===ws) this.setStatus('连接服务器失败，请稍后重试。',true);
    };
    ws.onclose=()=>{
      if(this.socket!==ws) return;
      this.socket=null; this.setFormDisabled(false);
      this.setStatus('连接已断开。可用原房间码重新加入；若服务器已重启，请创建新房间。',true);
      document.getElementById('modal-online').classList.add('show');
      if(this.game&&this.game.online){
        this.game.waiting=true; this.game.ui.refresh();
      }
    };
  }

  send(msg){
    if(!this.socket||this.socket.readyState!==WebSocket.OPEN){
      this.setStatus('尚未连接到服务器。',true); return false;
    }
    this.socket.send(JSON.stringify(msg)); return true;
  }

  hydrateState(raw){
    const state=Object.assign(new BoardState(),raw);
    state.cellMap=new Map(state.cells.map(c=>[c.row+','+c.col,c]));
    if(state.endTurn===null) state.endTurn=Infinity;
    state.ui=null; state.renderer=null; state.frameRecorder=null;
    return state;
  }

  hydrateFrame(frame){
    return {state:this.hydrateState(frame.state),ms:frame.ms||0,fx:frame.fx||null};
  }

  undoStackFrom(msg){
    if(Array.isArray(msg.undoStack)) return msg.undoStack;
    return Array.from({length:msg.undoCount||0},()=>({type:'mod'}));
  }

  applyMeta(msg){
    const g=this.game;
    if(msg.phase) g.phase=msg.phase;
    if(Number.isFinite(msg.modsLeft)) g.modsLeft=msg.modsLeft;
    if('doubleUsedThisTurn' in msg) g.doubleUsedThisTurn=!!msg.doubleUsedThisTurn;
    if('undoCount' in msg||msg.undoStack) g.undoStack=this.undoStackFrom(msg);
    if('waiting' in msg) g.waiting=!!msg.waiting;
  }

  setupOnline(msg){
    this.room=msg.room||this.room;
    this.side=msg.side||this.side;
    this.choiceId=null;
    document.getElementById('modal-online').classList.remove('show');
    document.getElementById('modal-over').classList.remove('show');
    document.getElementById('modal-forced').classList.remove('show');
    document.getElementById('spawn-hint').classList.remove('show');
    document.querySelectorAll('.spawn-marker').forEach(el=>el.remove());
    document.getElementById('mode-info').textContent=`双人联机 · 你控制${this.side==='blue'?'蓝方':'红方'}`;
    const roomEl=document.getElementById('room-info');
    roomEl.textContent=`房间码 ${this.room}`;
    roomEl.style.display='';

    const game=new Game();
    game.online=true; game.localOwner=this.side;
    game.transport=action=>this.send({type:'action',...action});
    this.game=game; window.GAME=game;
    this.applyMeta(msg);
    game.state=this.hydrateState(msg.state);
    game.replay.frames=(msg.frames&&msg.frames.length?msg.frames:[{state:msg.state,ms:0,fx:null}]).map(f=>this.hydrateFrame(f));
    game.ui=new UI(game);
    document.getElementById('board').innerHTML='';
    game.renderer=new Renderer(document.getElementById('board'),game.state);
    game.state.ui=game.ui; game.state.renderer=game.renderer;
    game.renderer.build(); game.ai=new AIPlayer(game);
    document.getElementById('log').innerHTML='';
    game.ui.init();
    for(const entry of msg.logs||[]) this.appendLog(entry);
    this.setFormDisabled(false);
    this.setStatus('');
  }

  appendLog(entry){
    if(!this.game) return;
    const data=typeof entry==='string'?{text:entry}:entry;
    this.game.ui.log(data.text||data.msg||'',data.cls||'l-sys',{frame:data.frame});
  }

  applyState(msg){
    if(!this.game||!this.game.online){ this.setupOnline({...msg,room:this.room,side:this.side}); return; }
    const g=this.game;
    if(g.phase==='replay'){
      g.replay.token++;
      document.querySelectorAll('.l-replaying').forEach(el=>el.classList.remove('l-replaying'));
    }
    this.applyMeta(msg);
    g.replay.token++;
    g.state=this.hydrateState(msg.state);
    g.state.ui=g.ui; g.state.renderer=g.renderer;
    g.renderer.s=g.state;

    let frame=null;
    if(Array.isArray(msg.frames)) g.replay.frames=msg.frames.map(f=>this.hydrateFrame(f));
    if(msg.frame&&Number.isInteger(msg.frameIndex)){
      frame=this.hydrateFrame(msg.frame);
      g.replay.frames[msg.frameIndex]=frame;
    }
    g.renderer.sync(!frame);
    if('activeRobot' in msg) g.renderer.setActive(msg.activeRobot);
    if('execHighlight' in msg){
      g.ui.execHighlight=msg.execHighlight;
    }
    const fx=msg.fx||(frame&&frame.fx);
    if(fx&&fx.type==='zap'){
      const robot=g.state.robots.find(r=>r.id===fx.robotId);
      if(robot) g.renderer.flashZap(robot,fx.range);
    }
    g.ui.refresh();
  }

  handleChoice(msg){
    if(!this.game) return;
    this.choiceId=msg.requestId;
    if(msg.kind==='forced'){
      const modal=document.getElementById('modal-forced');
      document.getElementById('forced-title').textContent=`脉冲命中 ${msg.targetId}`;
      document.getElementById('forced-body').textContent='选择一个让它立即执行的动作：';
      const host=document.getElementById('forced-actions'); host.innerHTML='';
      for(const action of msg.actions||['forward1','turnLeft','turnRight','load','unload']){
        const tile=TILES[action]; if(!tile) continue;
        const button=document.createElement('button');
        button.className='btn'; button.style.minWidth='80px';
        button.innerHTML=`${tile.icon}<br>${tile.name}`;
        button.onclick=()=>{
          if(this.choiceId!==msg.requestId) return;
          this.choiceId=null; modal.classList.remove('show');
          this.send({type:'choice',requestId:msg.requestId,value:action});
        };
        host.appendChild(button);
      }
      modal.classList.add('show');
    }else if(msg.kind==='spawn'){
      this.game.ui.chooseSpawnCell(msg.cells,msg.owner||this.side).then(cell=>{
        if(this.choiceId!==msg.requestId) return;
        this.choiceId=null;
        this.send({type:'choice',requestId:msg.requestId,value:cell});
      });
    }
  }

  handleMessage(msg){
    switch(msg.type){
      case 'welcome':
        this.setupOnline(msg); break;
      case 'state':
        this.applyState(msg); break;
      case 'log':
        this.appendLog(msg); break;
      case 'peer':
        if(this.game){
          this.game.waiting='waiting' in msg?!!msg.waiting:!msg.connected;
          this.game.ui.refresh();
        }
        break;
      case 'choice':
        this.handleChoice(msg); break;
      case 'gameover':
        if(this.game) this.game.ui.showGameOver(msg.winner,msg.detail||'');
        break;
      case 'reset':
        this.setupOnline({...msg,room:this.room,side:this.side}); break;
      case 'error': {
        const text=msg.message||msg.error||'服务器拒绝了该操作。';
        this.setStatus(text,true);
        if(this.game) this.game.ui.log(text,'l-warn');
        this.setFormDisabled(false);
        break;
      }
    }
  }
}

window.App=new OnlineApp();
