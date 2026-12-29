import {useEffect,useRef,useState} from 'react';
import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import {SearchAddon} from '@xterm/addon-search';
import {WebglAddon} from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import {api,isPreview} from './api';
import {isLocalSession,sessionName} from '../shared/sessions';
import {terminalTheme,terminalBackground} from './terminal-theme';
import {terminalFontFamily,terminalFontLoads} from '../shared/fonts';
import {loadFontCatalog,acquireTerminalFont,type TerminalFontBundle} from './terminal-font-bundle';
import {scopedTerminalFontFamily} from './terminal-font-scope';
import type {TerminalSearchTarget} from './terminal-scrollback';
import {decodeTerminalBytes} from './terminal-output';
import {TerminalCommandMarks} from './terminal-command-marks';
import './terminal-command-marks.css';
import './terminal-fonts.css';
import './fonts.css';
import {TerminalPasteController,TerminalPastePanel,type PasteState} from './TerminalPaste';
import {holdPasteEnter} from './terminal-paste-keys';
import type {AppSettings,SessionInfo,SendCommandRequest} from '../shared/types';
export type TerminalCommandSender=(request:Omit<SendCommandRequest,'sessionId'|'bracketedPaste'>)=>Promise<void>;
// Leave alternate-screen/mouse/paste modes without clearing normal scrollback.
const disconnectedModes='\x1b[?2026l\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?2004l\x1b[!p\x1b[?25h\x1b[999999;1H';
export function keyChord(e:KeyboardEvent){
 const names:Record<string,string>={Equal:'=',Minus:'-',Comma:',',Period:'.',Space:'Space',BracketLeft:'[',BracketRight:']'};
 const key=names[e.code]||(e.code.startsWith('Key')?e.code.slice(3):e.code.startsWith('Digit')?e.code.slice(5):e.key.length===1?e.key.toUpperCase():e.key);
 return [e.ctrlKey?'Ctrl':'',e.altKey?'Alt':'',e.shiftKey?'Shift':'',e.metaKey?'Meta':'',key].filter(Boolean).join('+');
}
export function mouseChord(e:MouseEvent){
 const key=({1:'MouseMiddle',2:'MouseRight',3:'MouseBack',4:'MouseForward'} as Record<number,string>)[e.button];
 if(!key)return'';
 return[e.ctrlKey?'Ctrl':'',e.altKey?'Alt':'',e.shiftKey?'Shift':'',e.metaKey?'Meta':'',key].filter(Boolean).join('+');
}
export default function TerminalView({session,settings,active,visible=active,onFontSizeChange,disconnected=false,reconnecting=false,reconnectError='',onReconnect,onCancelReconnect,onSudoPassword,onCommandSender,onSearchTarget,onSearchAll}:{session:SessionInfo;settings:AppSettings;active:boolean;visible?:boolean;onFontSizeChange?:(size:number)=>void;disconnected?:boolean;reconnecting?:boolean;reconnectError?:string;onReconnect?:()=>void;onCancelReconnect?:()=>void;onSudoPassword?:()=>void;onSearchTarget?:(tabId:string,target:TerminalSearchTarget|null)=>void;onSearchAll?:(query:string)=>void;onCommandSender?:(sessionId:string,sender:TerminalCommandSender|null)=>void}){
 const host=useRef<HTMLDivElement>(null);const term=useRef<Terminal|null>(null);const requestFit=useRef<(()=>void)|null>(null);const search=useRef<SearchAddon|null>(null);const current=useRef(settings);const fontCallback=useRef(onFontSizeChange);
 const [searchOpen,setSearchOpen]=useState(false);const [query,setQuery]=useState('');const [background,setBackground]=useState('');const [fontWarning,setFontWarning]=useState('');const activeFont=useRef<TerminalFontBundle|null>(null);
 const [closedEvent,setClosedEvent]=useState<{id:string;message:string}|null>(null);
 const [pasteState,setPasteState]=useState<PasteState>(null);const pasteController=useRef<TerminalPasteController|null>(null);
 const transport=useRef(session.id);const displayedTransport=useRef(session.id);const online=useRef(true);const callbacks=useRef({onReconnect,onCancelReconnect,onSudoPassword});
 const isDisconnected=disconnected||closedEvent?.id===session.id;
 transport.current=session.id;online.current=!isDisconnected&&!reconnecting;callbacks.current={onReconnect,onCancelReconnect,onSudoPassword};
 const tabId=session.tabId||session.id;
 const local=isLocalSession(session);
 const fontScope=useRef('');if(!fontScope.current)fontScope.current=crypto.randomUUID();
 const focused=useRef(active);focused.current=active;
 const locatingHit=useRef(false);
 const commandMarks=useRef<TerminalCommandMarks|null>(null);
 current.current=settings;fontCallback.current=onFontSizeChange;
 useEffect(()=>{
  const terminal=new Terminal({allowTransparency:true,convertEol:false,fontFamily:scopedTerminalFontFamily('monospace',fontScope.current),fontSize:settings.fontSize,fontWeight:400,fontWeightBold:settings.terminalBold?700:400,drawBoldTextInBrightColors:false,lineHeight:settings.lineHeight,cursorBlink:settings.cursorBlink,scrollback:10000,theme:terminalTheme(settings.theme,settings.terminalPalette),macOptionIsMeta:false});
  const element=host.current!;
  term.current=terminal;const fitter=new FitAddon();const finder=new SearchAddon();search.current=finder;terminal.loadAddon(fitter);terminal.loadAddon(finder);terminal.open(element);
  const marks=new TerminalCommandMarks(terminal,element.parentElement!,text=>api.writeClipboard(text));commandMarks.current=marks;
  try{const gpu=new WebglAddon();gpu.onContextLoss(()=>gpu.dispose());terminal.loadAddon(gpu);}catch{/* xterm's standard renderer remains usable when GPU is unavailable. */}
  let disposed=false;let resizeFrame=0;let lastSize='';
  const resize=()=>{resizeFrame=0;if(disposed||element.clientWidth===0||element.clientHeight===0)return;fitter.fit();const size=`${transport.current}:${terminal.cols}x${terminal.rows}`;if(size!==lastSize){lastSize=size;api.terminalResize(transport.current,terminal.cols,terminal.rows);}};
  const scheduleResize=()=>{if(!disposed&&!resizeFrame)resizeFrame=requestAnimationFrame(resize);};
  requestFit.current=scheduleResize;
  const observer=new ResizeObserver(scheduleResize);observer.observe(element);scheduleResize();
  const paste=new TerminalPasteController(text=>{if(online.current){marks.tracker.clearNavigation();terminal.paste(text);}},setPasteState);pasteController.current=paste;
  const pasteRoot=element.parentElement!;
  const pasteKeyboard=(event:KeyboardEvent)=>{
   if(!focused.current||event.key!=='Enter'||!(event.target instanceof Element))return;
   const consume=()=>{event.preventDefault();event.stopImmediatePropagation();};
   const target=event.target;
   const chooser=target.closest('.terminal-paste-dialog');
   const queue=paste.state?.mode==='lines'&&(element.contains(target)||!!target.closest('.terminal-paste-queue'));
   if(!chooser&&!queue)return;
   const control=event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey;
   const plain=!event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey;
   if(event.isComposing||event.keyCode===229){
    // The editable draft still receives its IME confirmation; never send it
    // to the shell or turn it into a paste action.
    if(!target.matches('[data-paste-editor]'))consume();
    return;
   }
   if(chooser&&paste.state?.mode==='choose'){
    const choice=control?'lines':plain?(target.matches('[data-paste-editor]')?'all':target.closest<HTMLElement>('[data-paste-choice]')?.dataset.pasteChoice):undefined;
    const cancel=plain&&!!target.closest('[data-paste-cancel]');
    if(!choice&&!cancel)return;
    consume();if(event.repeat)return;holdPasteEnter();
    if(cancel)paste.cancel();else paste.choose(choice as 'all'|'lines');
    if(paste.state?.mode!=='choose')terminal.focus();
   }else if(queue&&control){
    consume();if(event.repeat)return;holdPasteEnter();
    if(online.current)paste.next();terminal.focus();
   }else if(queue&&plain){
    if(event.repeat){consume();return;}
    // Let xterm submit, or a focused queue button activate, exactly once.
    // Submission/cancellation may remove the queue and focus the terminal.
    holdPasteEnter();
   }
  };
  pasteRoot.addEventListener('keydown',pasteKeyboard,true);
  const offerClipboard=()=>{const target=transport.current;void api.readClipboard().then(text=>{if(!disposed&&online.current&&focused.current&&transport.current===target)paste.offer(text);}).catch(()=>{});};
  const nativePaste=(event:ClipboardEvent)=>{event.preventDefault();event.stopImmediatePropagation();if(focused.current&&online.current&&paste.state?.mode!=='choose')paste.offer(event.clipboardData?.getData('text/plain')||'');};
  element.addEventListener('paste',nativePaste,true);
  const input=terminal.onData(data=>{if(online.current){if(!isPreview)api.terminalInput(transport.current,data);paste.input(data);}});
  const binaryInput=terminal.onBinary(data=>{if(!isPreview&&online.current)api.terminalBinaryInput(transport.current,data);});
  let outputTransport=transport.current;
  const remove=api.onEvent(event=>{
   if(event.type==='terminal'&&event.sessionId===transport.current){if(outputTransport!==event.sessionId){marks.resetSession();outputTransport=event.sessionId;}terminal.write(decodeTerminalBytes(event.data),()=>api.terminalAck(event.sessionId,event.bytes));}
   if(event.type==='sessionClosed'&&event.sessionId===transport.current){online.current=false;paste.cancel();marks.resetSession();setClosedEvent({id:event.sessionId,message:event.message});terminal.write(disconnectedModes+`\r\n\x1b[90m[${local?'本地进程已退出':'连接已断开'}]\x1b[0m\r\n`);}
  });
  const selection=terminal.onSelectionChange(()=>{if(!locatingHit.current&&current.current.copyOnSelect&&terminal.hasSelection())void api.writeClipboard(terminal.getSelection());});
  const perform=(chord:string)=>{
   const keys=current.current.shortcuts;
   if(chord&&chord===keys.reconnect&&!online.current&&callbacks.current.onReconnect){callbacks.current.onReconnect();return true;}
   if(chord&&chord===keys.sudoPassword&&online.current&&callbacks.current.onSudoPassword){callbacks.current.onSudoPassword();return true;}
   if(chord===keys.copy){if(terminal.hasSelection())void api.writeClipboard(terminal.getSelection());return true;}
   if(chord&&(chord===keys.paste||chord===keys.pasteMouse||chord===keys.pasteMouseSecondary)){offerClipboard();return true;}
   if(chord===keys.search){setSearchOpen(true);return true;}
   if(chord&&chord===keys.previousCommand)return marks.navigate(-1);
   if(chord&&chord===keys.nextCommand)return marks.navigate(1);
   if(chord===keys.fontUp||chord===keys.fontDown){const size=Math.max(8,Math.min(40,(terminal.options.fontSize||14)+(chord===keys.fontUp?1:-1)));if(fontCallback.current)fontCallback.current(size);else terminal.options.fontSize=size;scheduleResize();return true;}
   return false;
  };
  terminal.attachCustomKeyEventHandler(event=>{
   if(!focused.current||paste.state?.mode==='choose'){event.preventDefault();return false;}
   if(event.type!=='keydown'||event.isComposing)return true;
   if(paste.state?.mode==='lines'&&event.key==='Enter'&&!event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey)return true;
   const chord=keyChord(event);if(event.repeat&&((chord===current.current.shortcuts.reconnect&&!online.current)||(chord===current.current.shortcuts.sudoPassword&&online.current)))return false;
   // Returning false only stops xterm; cancel the browser action as well so a
   // handled paste shortcut cannot paste again before the clipboard IPC returns.
   if(perform(chord)){event.preventDefault();return false;}
   return true;
  });
  const mouse=(event:MouseEvent)=>{const chord=mouseChord(event);if(chord&&perform(chord)){event.preventDefault();event.stopImmediatePropagation();terminal.focus();}};
  const context=(event:MouseEvent)=>{const chord=mouseChord(event);if(chord&&Object.values(current.current.shortcuts).includes(chord))event.preventDefault();};
  element.addEventListener('mousedown',mouse,true);element.addEventListener('contextmenu',context);if(focused.current)terminal.focus();
  return()=>{disposed=true;cancelAnimationFrame(resizeFrame);remove();input.dispose();binaryInput.dispose();selection.dispose();observer.disconnect();pasteRoot.removeEventListener('keydown',pasteKeyboard,true);element.removeEventListener('paste',nativePaste,true);element.removeEventListener('mousedown',mouse,true);element.removeEventListener('contextmenu',context);pasteController.current=null;marks.dispose();commandMarks.current=null;terminal.dispose();activeFont.current?.release();activeFont.current=null;term.current=null;search.current=null;requestFit.current=null;};
 },[tabId]);
 useEffect(()=>{
  const terminal=term.current;if(!terminal||!onSearchTarget)return;
  onSearchTarget(tabId,{
   buffer:()=>terminal.buffer.active,
   show:hit=>{
    if(!focused.current)return;
    locatingHit.current=true;
    try{
     terminal.select(hit.column,hit.row,(hit.endRow-hit.row)*terminal.cols+hit.endColumn-hit.column);
     terminal.scrollToLine(Math.max(0,hit.row-Math.floor(terminal.rows/2)));
    }finally{locatingHit.current=false;}
   },
  });
  return()=>onSearchTarget(tabId,null);
 },[tabId,onSearchTarget]);
 useEffect(()=>{
  if(displayedTransport.current===session.id)return;
  displayedTransport.current=session.id;
  pasteController.current?.cancel();
  term.current?.write(disconnectedModes+`\r\n\x1b[90m──────── ${local?'已重新打开本地终端':'已重新连接'} ────────\x1b[0m\r\n`);
  requestFit.current?.();
  if(active)term.current?.focus();
 },[session.id,active]);
 useEffect(()=>{if(isDisconnected||reconnecting)pasteController.current?.cancel();},[isDisconnected,reconnecting]);
 useEffect(()=>{commandMarks.current?.update(settings.commandMarks,visible,active);},[settings.commandMarks,visible,active,tabId]);
 useEffect(()=>{if(isDisconnected||reconnecting)commandMarks.current?.resetSession();},[isDisconnected,reconnecting]);
 useEffect(()=>{
  const terminal=term.current;if(!terminal)return;let cancelled=false;
  const refresh=()=>{terminal.options.fontSize=settings.fontSize;terminal.options.lineHeight=settings.lineHeight;terminal.clearTextureAtlas();terminal.refresh(0,terminal.rows-1);requestFit.current?.();};
  // First output must not wait for Windows to enumerate every installed font.
  // Start with available faces, then replace them when the composite family is ready.
  if(!activeFont.current)void Promise.all(terminalFontLoads(settings).map(font=>document.fonts.load(font,'M中文'))).catch(()=>undefined).then(()=>{
   if(cancelled||term.current!==terminal||activeFont.current)return;
   terminal.options.fontFamily=scopedTerminalFontFamily(terminalFontFamily(settings),fontScope.current);refresh();
  });
  // The composite family selects the two physical weights before xterm measures cells.
  void loadFontCatalog().then(catalog=>acquireTerminalFont(settings,catalog)).then(bundle=>{
   if(cancelled||term.current!==terminal){bundle.release();return;}
   const previous=activeFont.current;activeFont.current=bundle;
   terminal.options.fontFamily=scopedTerminalFontFamily(bundle.family,fontScope.current);terminal.options.fontWeight=400;
   setFontWarning(bundle.warnings.join(' '));refresh();previous?.release();
  }).catch(async error=>{
   if(cancelled||term.current!==terminal)return;
   if(!activeFont.current){await Promise.all(terminalFontLoads(settings).map(font=>document.fonts.load(font,'M中文'))).catch(()=>undefined);if(cancelled||term.current!==terminal)return;terminal.options.fontFamily=scopedTerminalFontFamily(terminalFontFamily(settings),fontScope.current);}
   setFontWarning(`${error.message} 暂时保留可用字体。`);refresh();
  });
  return()=>{cancelled=true;};
 },[tabId,settings.fontFamily,settings.chineseFont,settings.fontSize,settings.fontWeight,settings.chineseFontWeight,settings.lineHeight]);
 // Keep ANSI emphasis in the buffer; only change its visual weight, including existing output.
 useEffect(()=>{const terminal=term.current;if(!terminal)return;terminal.options.fontWeightBold=settings.terminalBold?700:400;terminal.clearTextureAtlas();terminal.refresh(0,terminal.rows-1);},[tabId,settings.terminalBold]);
 useEffect(()=>{if(term.current)term.current.options.cursorBlink=settings.cursorBlink;},[settings.cursorBlink]);
 useEffect(()=>{if(term.current)term.current.options.theme=terminalTheme(settings.theme,settings.terminalPalette);},[settings.theme,settings.terminalPalette]);
 useEffect(()=>{
  const target=session.id;
  onCommandSender?.(target,async request=>{
   if(!online.current||transport.current!==target||!term.current)throw new Error(local?'本地进程已退出，请重新打开后再发送命令。':'目标终端已断开，请重新连接后再发送命令。');
   await api.sendCommand({...request,sessionId:target,bracketedPaste:term.current.modes.bracketedPasteMode});
   if(focused.current&&transport.current===target)term.current?.focus();
  });
  return()=>onCommandSender?.(target,null);
 },[session.id,onCommandSender]);
 useEffect(()=>{let cancelled=false;if(!settings.backgroundImage){setBackground('');return;}void api.backgroundData(settings.backgroundImage).then(data=>{if(!cancelled)setBackground(data);}).catch(()=>setBackground(''));return()=>{cancelled=true;};},[settings.backgroundImage]);
 useEffect(()=>{if(visible){requestFit.current?.();const frame=requestAnimationFrame(()=>{
  const terminal=term.current;if(!terminal)return;
  terminal.refresh(0,terminal.rows-1);
  // A newly opened paste dialog may already own focus before this frame runs.
  // Do not replace its default button or the user's editing position.
  if(!focused.current||host.current?.parentElement?.contains(document.activeElement))return;
  // The chooser restores its own last focused control when this tab returns.
  if(!host.current?.parentElement?.querySelector('.terminal-paste-dialog'))terminal.focus();
 });return()=>cancelAnimationFrame(frame);}},[visible,active]);
 return <div className="terminal-instance" data-active={active} style={{position:'relative',height:'100%',minHeight:0,display:visible?'block':'none',background:terminalBackground(settings.theme,settings.terminalPalette)}}>
  {background&&<div style={{position:'absolute',inset:0,backgroundImage:`url(${background})`,backgroundSize:'cover',backgroundPosition:'center',opacity:settings.backgroundOpacity,pointerEvents:'none'}}/>}
  <div ref={host} style={{position:'absolute',inset:isDisconnected||reconnecting||pasteState?.mode==='lines'?'10px 12px 76px':'10px 12px',minHeight:0}}/>
  {pasteState&&pasteController.current&&<TerminalPastePanel state={pasteState} controller={pasteController.current} terminal={term.current} connectionName={sessionName(session)} active={active} />}
  {(isDisconnected||reconnecting)&&onReconnect&&<div className="terminal-reconnect" role="status"><div><strong>{local?(reconnecting?'正在重新打开…':'本地进程已退出'):(reconnecting?'正在重新连接…':'连接已断开')}</strong><span>{reconnectError||closedEvent?.message||'原终端内容已保留'}</span></div>{reconnecting?<button className="button secondary small" onClick={onCancelReconnect}>{local?'取消打开':'取消重连'}</button>:<button className="button secondary small" onClick={onReconnect}>{local?'重新打开':'重新连接'}{settings.shortcuts.reconnect&&<kbd>{settings.shortcuts.reconnect.replaceAll('+',' + ')}</kbd>}</button>}</div>}
  {fontWarning&&<div className="terminal-font-warning" role="status">{fontWarning}</div>}
  {searchOpen&&<div className="terminal-search" style={{position:'absolute',right:20,top:12,display:'flex',gap:6,padding:8,background:'var(--surface-raised)',border:'1px solid var(--border)',borderRadius:10,zIndex:5}}><input autoFocus placeholder="搜索终端输出" value={query} onChange={e=>{setQuery(e.target.value);search.current?.findNext(e.target.value);}} onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape'){setSearchOpen(false);term.current?.focus();}if(e.key==='Enter')e.shiftKey?search.current?.findPrevious(query):search.current?.findNext(query);}}/>{onSearchAll&&<button onClick={()=>{setSearchOpen(false);onSearchAll(query);}}>全部标签</button>}<button onClick={()=>search.current?.findPrevious(query)}>↑</button><button onClick={()=>search.current?.findNext(query)}>↓</button><button onClick={()=>{setSearchOpen(false);term.current?.focus();}}>×</button></div>}
 </div>;
}
