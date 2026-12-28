// Chrome serializes this function into the active tab's isolated world.
export function capture() {
  const hidden='[hidden],[aria-hidden="true"],script,style,noscript,template,#nav-notification-popover-container,.popover-region-notifications,[data-region="popover-region-notifications"],[data-region="notification-count"],[data-testid="notification-count"],[contenteditable]:not([contenteditable="false"])';
  const controls='input,textarea,select,button';
  const limit=20001;
  const mathSelector='mjx-container,.katex,math';
  const range=new Range();
  const omitted='[ячейка вне видимой области]';
  let needsImage=false;

  function seen(rect) {
    return rect.width>0 && rect.height>0 && rect.bottom>0 && rect.top<innerHeight && rect.right>0 && rect.left<innerWidth;
  }
  function visible(element) {
    return seen(element.getBoundingClientRect()) && element.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  }
  function textOnScreen(node) {
    const value=node.parentElement.closest('pre')?node.data:node.data.replace(/\s+/g,' ');
    if(!value.trim() || getComputedStyle(node.parentElement).visibility!=='visible') return '';
    range.selectNodeContents(node);
    const rect=range.getBoundingClientRect();
    if(!seen(rect)) return '';
    if(rect.top>=0 && rect.bottom<=innerHeight && rect.left>=0 && rect.right<=innerWidth) return value;
    const words=[];
    for(const word of node.data.matchAll(/\S+/g)) {
      range.setStart(node,word.index);
      range.setEnd(node,word.index+word[0].length);
      if(seen(range.getBoundingClientRect())) words.push(word[0]);
    }
    return words.join(' ');
  }

  function mathText(node) {
    const tag=node.localName;
    if(tag==='annotation' || tag==='annotation-xml') return '';
    if(!node.children.length) return node.textContent.trim();
    const parts=Array.from(node.children,mathText);
    if(tag==='semantics') return parts[0]||'';
    if(tag==='mtable') return '\n'+parts.join('\n')+'\n';
    if(tag==='mtr' || tag==='mlabeledtr') return parts.join(' | ');
    if(tag==='msub' || tag==='munder') return parts[0]+'_{'+parts[1]+'}';
    if(tag==='msup' || tag==='mover') return parts[0]+'^{'+parts[1]+'}';
    if(tag==='msubsup' || tag==='munderover') return parts[0]+'_{'+parts[1]+'}^{'+parts[2]+'}';
    if(tag==='mfrac') return '('+parts[0]+')/('+parts[1]+')';
    if(tag==='msqrt') return '√('+parts.join(' ')+')';
    return parts.join(' ');
  }

  function renderMath(element) {
    const math=element.matches('math')?element:element.querySelector('math');
    const semantic=math && mathText(math).trim();
    if(semantic) return semantic;
    const tex=element.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim();
    if(tex) return tex;
    const label=element.getAttribute('aria-label')?.trim();
    if(label) return label;
    // A rendered SVG can contain only glyph outlines.
    needsImage=true;
    return '[формула на снимке]';
  }

  function optionsText(select) {
    const options=Array.from(select.options)
      .filter(option=>option.value && !option.disabled && !option.hidden && !option.closest('optgroup[disabled],[hidden]'))
      .slice(0,20)
      .map(option=>option.textContent.trim().slice(0,160))
      .filter(Boolean);
    return options.length?' [варианты: '+options.join(' / ')+']':'';
  }

  function listNumber(item) {
    const list=item.parentElement;
    if(!list?.matches('ol,ul')) return null;
    const siblings=Array.from(list.children).filter(child=>child.matches('li'));
    const direction=list.hasAttribute('reversed')?-1:1;
    let number=list.hasAttribute('start')?list.start:direction===-1?siblings.length:1;
    for(const sibling of siblings) {
      if(sibling.hasAttribute('value')) number=sibling.value;
      if(sibling===item) return number;
      number+=direction;
    }
    return null;
  }

  function listIdentifier(item) {
    const number=listNumber(item);
    if(number===null) return null;
    const style=getComputedStyle(item).listStyleType;
    if(/^(?:upper|lower)-(?:alpha|latin)$/.test(style) && number>0) {
      let letters='';
      for(let n=number;n>0;n=Math.floor((n-1)/26)) letters=String.fromCharCode(97+(n-1)%26)+letters;
      return style.startsWith('upper')?letters.toUpperCase():letters;
    }
    return number;
  }

  function collect(root) {
    const pieces=[];
    let size=0;
    function append(text) {
      pieces.push(text);
      size+=text.length;
    }
    function visit(node) {
      if(size>=limit) return;
      if(node.nodeType===Node.TEXT_NODE) {
        append(textOnScreen(node));
        return;
      }
      if(node.nodeType!==Node.ELEMENT_NODE || node.matches(hidden)) return;
      if(node.matches(mathSelector)) {
        if(visible(node)) append(' '+renderMath(node)+' ');
        return;
      }
      if(node.matches('table')) {
        if(!visible(node)) return;
        const rows=[];
        for(const row of node.rows) {
          if(!visible(row)) continue;
          rows.push(Array.from(row.cells,cell=>visible(cell)?collect(cell).trim().replace(/\s+/g,' '):omitted).join(' | '));
          if(rows.length>=150) break;
        }
        if(rows.length) append('\n'+rows.join('\n')+'\n');
        return;
      }
      if(node.matches('select')) {
        if(visible(node)) append(optionsText(node));
        return;
      }
      if(node.matches(controls)) return;
      if(node.matches('br')) {
        append('\n');
        return;
      }
      const block=node.matches('p,li,div,pre,tr,h1,h2,h3,h4,label,article,section');
      const start=pieces.length;
      for(const child of node.childNodes) visit(child);
      if(block && pieces.length>start) {
        const number=node.matches('li')?listIdentifier(node):null;
        const prefix=number!==null && !/^\s*(?:\d+|[A-Za-zА-Яа-яЁё])[.)]\s/u.test(pieces.slice(start).join(''))?number+'. ':'';
        pieces[start]='\n'+prefix+pieces[start];
        append('\n');
      }
    }
    visit(root);
    return pieces.join('').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n');
  }

  const optionOrder=[];
  const printedOption=/^((?:\d{1,3}|[A-Za-zА-Яа-яЁё]))([.):]|[–—-])\s+(.*)$/u;
  const controlSelector='input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]';

  function registerOption(value,identifier,position) {
    const printed=value.match(printedOption);
    optionOrder.push({identifier:printed?.[1]||String(identifier),text:printed?.[3]||value,position});
    return printed?value:identifier+'. '+value;
  }

  function registerLetterLists() {
    for(const list of document.querySelectorAll('ol,ul')) {
      if(list.closest(hidden) || list.querySelector(controlSelector)) continue;
      const items=Array.from(list.children).filter(item=>item.matches('li') && item.checkVisibility());
      if(items.length<2 || items.some(item=>item.querySelector('ol,ul'))) continue;
      const lettered=getComputedStyle(list).listStyleType.match(/^(?:upper|lower)-(?:alpha|latin)$/);
      const lines=items.map(item=>visible(item)?collect(item).replace(/\s+/g,' ').trim():'');
      if(!lettered && !lines.filter(Boolean).every(line=>/^[A-Za-zА-Яа-яЁё][.):]\s/u.test(line))) continue;
      lines.forEach((line,i)=>{
        if(line) registerOption(line,listIdentifier(items[i]),i+1);
      });
    }
  }

  function choiceGroups() {
    const groups=new Map();
    for(const control of document.querySelectorAll(controlSelector)) {
      if(control.closest(hidden)) continue;
      const label=Array.from(control.labels||[]).find(node=>!node.closest(hidden))
        || control.closest('label')
        || document.getElementById(control.getAttribute('aria-labelledby')?.split(/\s+/)[0])
        || (control.matches('[role]')?control:control.parentElement?.querySelectorAll(controlSelector).length===1?control.parentElement:null);
      if(!label || label.closest(hidden) || !label.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
      const rect=label.getBoundingClientRect();
      if(!rect.width || !rect.height) continue;
      const container=control.closest('fieldset,[role="radiogroup"],[role="group"],.que') || control.form || document.body;
      const isRadio=control.matches('input[type="radio"],[role="radio"]');
      const groupName=isRadio?'radio:'+(control.name||''):'checkbox';
      if(!groups.has(container)) groups.set(container,new Map());
      const names=groups.get(container);
      if(!names.has(groupName)) names.set(groupName,[]);
      names.get(groupName).push({label,rect,shown:seen(rect)});
    }

    const result=[];
    for(const [container,names] of groups) {
      for(const entries of names.values()) {
        if(entries.length<2) continue;
        entries.sort((a,b)=>Math.abs(a.rect.top-b.rect.top)>4?a.rect.top-b.rect.top:a.rect.left-b.rect.left);
        const options=entries.flatMap(({label,shown},i)=>{
          if(!shown) return [];
          const value=collect(label).replace(/\s+/g,' ').trim();
          if(!value) return [];
          const item=label.closest('li');
          const number=item?.parentElement?.matches('ol')?listIdentifier(item):i+1;
          return [registerOption(value,number,i+1)];
        });
        if(!options.length) continue;
        const legend=container.querySelector(':scope > legend');
        const title=legend && visible(legend)?collect(legend).trim():'';
        result.push((title?title+'\n':'')+options.join('\n'));
      }
    }
    return result;
  }

  const page=collect(document.body).trim();
  const graph=/размеченн[а-яё]*\s+граф|р[её]бра\s+графа|р[её]бер\s+графа|схем[аеуы]\s+маршрута/iu.test(page);
  const groups=graph?[]:choiceGroups();
  const choices=groups.length?'\n\nВарианты ответа по порядку на странице:\n'+groups.join('\n\n').slice(0,3500):'';
  if(!graph) registerLetterLists();
  return {text:page.slice(0,limit-choices.length)+choices,needsImage:needsImage||graph,optionOrder};
}
