export function showOverlay(text, action, revision, presentation='frame', badgeNumber='') {
  // Runs in the extension's isolated world for this document.
  const state=globalThis.studyAnswerState ??= {revision:0};
  if(!state.views) {
    document.querySelectorAll(':root > [data-study-assistant-layer]').forEach(layer=>layer.remove());
    state.views=new Map();
  }

  function activeModes() {
    return Array.from(state.views).filter(([,view])=>view.enabled && view.host.isConnected).map(([mode])=>mode);
  }

  function syncViews() {
    for(const view of state.views.values()) {
      const shown=view.enabled;
      if(shown===view.shown) continue;
      view.shown=shown;
      if(shown) {
        view.host.style.removeProperty('display');
        view.fit();
      } else {
        view.host.style.setProperty('display','none','important');
      }
    }
  }

  function clearViews() {
    clearTimeout(state.changeTimer);
    state.changeTimer=undefined;
    for(const view of state.views.values()) {
      view.listeners.abort();
      view.host.remove();
    }
    state.views.clear();
    state.answerRevision=undefined;
  }

  const notificationRegion='#nav-notification-popover-container,.popover-region-notifications,[data-region="popover-region-notifications"],[data-region="notification-count"],[data-testid="notification-count"]';
  function notificationCounter() {
    const selector=[
      '#nav-notification-popover-container [data-region="count-container"]',
      '.popover-region-notifications .count-container',
      '[data-region="popover-region-notifications"] .count-container',
      '[data-region="notification-count"]',
      '[data-testid="notification-count"]'
    ].join(',');
    return Array.from(document.querySelectorAll(selector)).find(node=>{
      const rect=node.getBoundingClientRect();
      return rect.width && rect.height && rect.right>0 && rect.left<innerWidth &&
        rect.bottom>0 && rect.top<innerHeight && node.checkVisibility();
    });
  }

  function taskKey() {
    const markers=document.querySelectorAll('[data-study-task], .que .qtext, [data-question-id] .question-text, fieldset#question > legend');
    const parts=[];
    for(const node of markers) {
      if(!node.checkVisibility() || node.closest('[data-study-task-reviewed]')) continue;
      const key=node.getAttribute('data-study-task') || node.textContent.replace(/\s+/g,' ').trim();
      if(key) parts.push(key.slice(0,1000));
    }
    return parts.join('|');
  }

  function watchChange() {
    if(!activeModes().length || state.answerRevision===undefined || state.notified) return;
    const key=taskKey();
    if((!key || key===state.taskKey) && !(state.nextUntil>Date.now() && state.revision>state.nextRevision)) return;
    if(state.changeTimer) return;
    state.changeTimer=setTimeout(()=>{
      state.changeTimer=undefined;
      if(!activeModes().length || state.notified) return;
      const key=taskKey();
      const differentTask=key && key!==state.taskKey;
      const nextControlChangedPage=state.nextUntil>Date.now() && state.revision>state.nextRevision;
      if(!differentTask && !nextControlChangedPage) return;
      state.notified=true;
      chrome.runtime.sendMessage({type:'study-task-changed'}).catch(()=>{});
    },400);
  }

  if(!state.observer) {
    const questionRegion='[data-study-task], .que, [data-question-id], fieldset#question';
    const mainRegion='main,[role="main"],#region-main';
    const incidental=[
      'script','style','noscript','template','body > header','[role="banner"]','nav','[role="navigation"]',
      'aside','[role="timer"]','[role="status"]','.que .info','.que .feedback','.que .outcome',notificationRegion
    ].join(',');
    state.observer=new MutationObserver(records=>{
      const region=document.querySelector(questionRegion)?questionRegion:document.querySelector(mainRegion)?mainRegion:null;
      const touchesQuestion=records.some(record=>{
        const element=record.target.nodeType===Node.ELEMENT_NODE?record.target:record.target.parentElement;
        if(!element || element.closest(incidental)) return false;
        if(!region || element.closest(region)) return true;
        if(record.type!=='childList') return false;
        return [...record.addedNodes,...record.removedNodes].some(node=>
          node.nodeType===Node.ELEMENT_NODE && (node.matches(region) || node.querySelector(region))
        );
      });
      if(!touchesQuestion) return;
      state.revision++;
      watchChange();
    });
    state.observer.observe(document.body,{subtree:true,childList:true,characterData:true,
      attributes:true,attributeFilter:['data-study-task','src','srcset','hidden','aria-hidden','open','d','points','x1','x2','y1','y2','transform']});
    document.addEventListener('click',event=>{
      if(!activeModes().length || state.answerRevision===undefined) return;
      const control=event.target.closest?.('button,a,input[type="submit"],[role="button"]');
      const name=(control?.getAttribute('aria-label')||control?.value||control?.textContent||'').trim();
      if(!/^(?:далее|следующ(?:ий|ая) (?:вопрос|задача|страница)|к следующему вопросу|вопрос\s+\d+|next(?: question| page)?)(?:\s*[›»→])?$/iu.test(name)) return;
      state.nextUntil=Date.now()+4000;
      state.nextRevision=state.revision;
      watchChange();
    },true);
  }
  if(action==='inspect') return {taskKey:taskKey()};
  if(action==='answer' && Array.isArray(presentation)) {
    for(const mode of presentation) showOverlay(text,action,revision,mode,badgeNumber);
    return {taskKey:state.taskKey,presentations:activeModes()};
  }
  if(action==='toggle') {
    const view=state.views.get(presentation);
    if(view?.enabled) {
      view.enabled=false;
      syncViews();
      return {handled:true,taskKey:state.taskKey,presentations:activeModes()};
    }
    const key=taskKey();
    const nextTaskPending=state.notified || (state.nextUntil>Date.now() && state.revision>state.nextRevision);
    const sameTask=key && state.taskKey?key===state.taskKey:state.answerRevision===state.revision;
    const isCurrent=state.answerRevision!==undefined && state.url===location.href && sameTask && !nextTaskPending;
    if(isCurrent && view?.host.isConnected) {
      view.enabled=true;
      syncViews();
      return {handled:true,taskKey:state.taskKey,presentations:activeModes()};
    }
    if(isCurrent) {
      const shown=showOverlay(state.answerText,'answer',state.answerRevision,presentation,state.badgeNumber);
      return {handled:true,...shown};
    }
  }
  if(!text) {
    clearViews();
    return {handled:false,revision:state.revision,taskKey:taskKey()};
  }
  state.answerRevision=action==='answer'?revision:undefined;
  state.answerText=text;
  state.badgeNumber=badgeNumber;
  state.url=location.href;
  state.taskKey=taskKey();
  state.notified=false;
  state.nextUntil=0;

  const oldView=state.views.get(presentation);
  oldView?.listeners.abort();
  oldView?.host.remove();
  state.views.delete(presentation);
  const target=presentation==='notification' && action==='answer' && /^[+−-]?\d+(?:[.,]\d+)?$/u.test(badgeNumber)
    ?notificationCounter():null;
  if(presentation==='notification' && !target) {
    return {taskKey:state.taskKey,presentations:activeModes()};
  }
  const defaultTop=140;
  const host=document.createElement('div');
  host.style.cssText='all:initial!important;position:fixed!important;top:'+defaultTop+'px!important;right:24px!important;z-index:2147483647!important';
  const shadow=host.attachShadow({mode:'closed'});

  const listeners=new AbortController();
  function display(fit,kind='frame') {
    host.dataset.studyAssistantLayer=kind;
    document.documentElement.append(host);
    const view={host,fit,listeners,enabled:true};
    state.views.set(presentation,view);
    window.addEventListener('resize',()=>{if(view.shown) fit();},{signal:listeners.signal});
    syncViews();
    return {taskKey:state.taskKey,presentations:activeModes()};
  }

  if(target) {
    const label=badgeNumber;
    host.style.setProperty('pointer-events','none','important');
    host.style.setProperty('right','auto','important');
    const badge=document.createElement('span');
    badge.setAttribute('role','status');
    badge.setAttribute('aria-label','Подсказка: '+label);
    badge.textContent=label;
    const style=getComputedStyle(target);
    badge.style.cssText='display:grid;place-items:center;box-sizing:border-box;padding:0 3px;white-space:nowrap;line-height:1';
    badge.style.fontFamily=style.fontFamily;
    badge.style.fontSize=style.fontSize;
    badge.style.fontWeight=style.fontWeight;
    badge.style.borderRadius=style.borderRadius;
    const transparent=style.backgroundColor==='rgba(0, 0, 0, 0)';
    badge.style.color=transparent?'#fff':style.color;
    badge.style.backgroundColor=transparent?'#d33939':style.backgroundColor;
    shadow.append(badge);
    function fitBadge() {
      const rect=target.getBoundingClientRect();
      const onScreen=target.isConnected && rect.width && rect.height &&
        rect.right>0 && rect.left<innerWidth && rect.bottom>0 && rect.top<innerHeight;
      host.style.setProperty('visibility',onScreen?'visible':'hidden','important');
      badge.style.minWidth=rect.width+'px';
      badge.style.height=rect.height+'px';
      const width=badge.getBoundingClientRect().width;
      host.style.setProperty('left',Math.max(0,rect.right-width)+'px','important');
      host.style.setProperty('top',rect.top+'px','important');
    }
    const result=display(fitBadge,'notification');
    const fitVisibleBadge=()=>{if(state.views.get(presentation)?.shown) fitBadge();};
    window.addEventListener('scroll',fitVisibleBadge,{capture:true,passive:true,signal:listeners.signal});
    const observer=new ResizeObserver(fitVisibleBadge);
    observer.observe(target);
    listeners.signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
    return result;
  }

  const style=document.createElement('style');
  style.textContent=`
    .answer{box-sizing:border-box;display:flex;flex-direction:column;width:max-content;
      max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);min-width:min(96px,calc(100vw - 16px));
      border:1px solid #0002;border-radius:8px;background:rgba(255,255,255,.28);color:#000;
      backdrop-filter:blur(4px);position:relative;overflow:hidden}
    .bar{display:flex;flex:0 0 auto;align-items:center;padding:1px 5px}
    pre{margin:0 9px 10px;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;min-width:0;min-height:0;
      max-width:min(390px,calc(100vw - 36px));max-height:min(65vh,460px);
      font:500 14px/1.5 system-ui;user-select:text;scrollbar-width:none}
    pre::-webkit-scrollbar{display:none}
    .sized pre{max-width:none;max-height:none;flex:1}
    button{border:0;border-radius:4px;padding:0 5px;background:transparent;color:inherit;
      cursor:pointer;font:17px/1.25 system-ui}
    button:hover,button:focus-visible{background:#789a8933}
    .move{flex:1;text-align:left;cursor:grab;touch-action:none;user-select:none;line-height:20px}
    .move,.close{color:transparent}
    .move:focus-visible,.close:focus-visible{outline:2px solid #789a89;outline-offset:-2px}
    .move:active{cursor:grabbing}
    .resize{position:absolute;bottom:0;right:0;width:18px;height:18px;touch-action:none;cursor:nwse-resize}
    .resize::after{content:'';position:absolute;right:3px;bottom:3px;width:7px;height:7px;
      border-right:1px solid currentColor;border-bottom:1px solid currentColor;opacity:.65}
  `;
  const frame=document.createElement('div');
  frame.className='answer';
  const bar=document.createElement('div');
  bar.className='bar';
  const value=document.createElement('pre');
  value.setAttribute('role','status');
  value.tabIndex=0;
  value.textContent=text;

  function button(label, content, className) {
    const node=document.createElement('button');
    node.type='button';
    node.textContent=content;
    node.className=className;
    node.title=label;
    node.setAttribute('aria-label',label);
    return node;
  }
  const move=button('Переместить подсказку','⠿','move');
  const close=button('Закрыть ответ','×','close');
  const resize=button('Изменить размер подсказки','','resize');
  close.onclick=()=>{
    for(const view of state.views.values()) view.enabled=false;
    syncViews();
    clearTimeout(state.changeTimer);
    state.changeTimer=undefined;
    if(typeof chrome!=='undefined' && chrome.runtime?.sendMessage) chrome.runtime.sendMessage({type:'study-answer-closed'}).catch(()=>{});
  };

  function clamp(value,min,max) {
    return Math.max(min,Math.min(value,max));
  }

  function applyGeometry(geometry) {
    const widthLimit=Math.max(1,innerWidth-16);
    const heightLimit=Math.max(1,innerHeight-16);
    if(geometry.width!==undefined) {
      frame.classList.add('sized');
      frame.style.width=clamp(geometry.width,Math.min(96,widthLimit),widthLimit)+'px';
      frame.style.height=clamp(geometry.height,Math.min(56,heightLimit),heightLimit)+'px';
    }
    const bounds=frame.getBoundingClientRect();
    const x=clamp(geometry.x,8,innerWidth-bounds.width-8);
    const y=clamp(geometry.y,8,innerHeight-bounds.height-8);
    host.style.setProperty('right','auto','important');
    host.style.setProperty('left',x+'px','important');
    host.style.setProperty('top',y+'px','important');
  }

  function keepCounterClear() {
    const counter=notificationCounter()?.getBoundingClientRect();
    if(!counter) return;
    const bounds=frame.getBoundingClientRect();
    const gap=8;
    if(bounds.right+gap<=counter.left || bounds.left>=counter.right+gap ||
      bounds.bottom+gap<=counter.top || bounds.top>=counter.bottom+gap) return;

    const below=counter.bottom+gap;
    if(below+bounds.height<=innerHeight-gap) {
      host.style.setProperty('top',below+'px','important');
      return;
    }
    const left=counter.left-bounds.width-gap;
    if(left>=gap) {
      host.style.setProperty('right','auto','important');
      host.style.setProperty('left',left+'px','important');
      return;
    }
    const right=counter.right+gap;
    if(right+bounds.width<=innerWidth-gap) {
      host.style.setProperty('right','auto','important');
      host.style.setProperty('left',right+'px','important');
      return;
    }
    const above=counter.top-bounds.height-gap;
    if(above>=gap) {
      host.style.setProperty('top',above+'px','important');
      return;
    }
    const roomBelow=innerHeight-below-gap;
    const roomAbove=counter.top-2*gap;
    frame.style.maxHeight=Math.max(1,roomBelow,roomAbove)+'px';
    host.style.setProperty('top',(roomBelow>=roomAbove?below:gap)+'px','important');
  }

  function adjust(bounds,dx,dy,resizing) {
    const geometry={...state.geometry,x:bounds.left,y:bounds.top};
    if(resizing) {
      geometry.width=bounds.width+dx;
      geometry.height=bounds.height+dy;
    } else {
      geometry.x+=dx;
      geometry.y+=dy;
    }
    frame.style.maxHeight='';
    applyGeometry(geometry);
    const final=frame.getBoundingClientRect();
    state.geometry=geometry.width===undefined
      ? {x:final.left,y:final.top}
      : {x:final.left,y:final.top,width:final.width,height:final.height};
    keepCounterClear();
  }

  function bindHandle(handle,resizing) {
    let drag;
    handle.addEventListener('pointerdown',event=>{
      if(event.button!==0) return;
      drag={id:event.pointerId,x:event.clientX,y:event.clientY,bounds:frame.getBoundingClientRect()};
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove',event=>{
      if(drag?.id!==event.pointerId) return;
      adjust(drag.bounds,event.clientX-drag.x,event.clientY-drag.y,resizing);
    });
    handle.addEventListener('lostpointercapture',()=>{drag=undefined;});
    handle.addEventListener('keydown',event=>{
      const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
      if(!delta) return;
      event.preventDefault();
      const step=event.shiftKey?24:8;
      adjust(frame.getBoundingClientRect(),delta[0]*step,delta[1]*step,resizing);
    });
  }
  bindHandle(move,false);
  bindHandle(resize,true);

  bar.append(move,close);
  frame.append(bar,value,resize);
  shadow.append(style,frame);
  return display(()=>{
    frame.style.maxHeight='';
    if(state.geometry) applyGeometry(state.geometry);
    else {
      const top=Math.min(defaultTop,Math.max(8,innerHeight-80));
      host.style.setProperty('top',top+'px','important');
      frame.style.maxHeight=Math.max(1,innerHeight-top-8)+'px';
    }
    keepCounterClear();
  });
}
