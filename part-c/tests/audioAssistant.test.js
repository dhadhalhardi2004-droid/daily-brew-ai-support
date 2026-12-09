import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioAssistant } from '../public/audio-assistant.js';
import { buildOpsBriefing } from '../public/ops-briefing.js';

class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.attributes = {};
    this.classes = new Set();
    this.classList = { add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name), toggle: (name, force) => force ? this.classes.add(name) : this.classes.delete(name) };
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.children = [];
    this.textContent = '';
    this.innerHTML = '';
  }
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  removeEventListener(type, callback) { if (this.listeners.get(type) === callback) this.listeners.delete(type); }
  setAttribute(name, value) { this.attributes[name] = value; }
  dispatchEvent() {}
  focus() {}
  closest() { return { hidden:false }; }
  replaceChildren() { this.children = []; }
  append(child) { this.children.push(child); }
  querySelector(selector) {
    if (selector === 'span') return this.label || (this.label = new FakeElement());
    if (selector === '.audio-stop-btn') return this.stop || (this.stop = new FakeElement());
    return null;
  }
  click() { this.listeners.get('click')?.({ target: this }); }
}

function installBrowser({ recognition = true, synthesis = true } = {}) {
  const elements = new Map(['chat-question','chat-mic','auto-read-toggle','ops-briefing-btn','audio-status'].map((id) => [id,new FakeElement()]));
  const notices = [];
  const spoken = [];
  const engine = {
    speaking:false, pending:false, canceled:0,
    speak(utterance) { this.speaking=true; spoken.push(utterance); },
    cancel() { this.speaking=false; this.pending=false; this.canceled+=1; },
  };
  class Recognition {
    start() { this.started=true; }
    stop() { this.stopped=true; }
    abort() { this.aborted=true; }
  }
  class Utterance { constructor(text) { this.text=text; } }
  const oldWindow=globalThis.window, oldDocument=globalThis.document, oldUtterance=globalThis.SpeechSynthesisUtterance;
  globalThis.window={speechSynthesis:synthesis?engine:null,...(recognition?{SpeechRecognition:Recognition}:{})};
  globalThis.document={getElementById:(id)=>elements.get(id),createElement:()=>new FakeElement()};
  globalThis.SpeechSynthesisUtterance=Utterance;
  const assistant=new AudioAssistant({onNotice:(...args)=>notices.push(args),onBriefing:()=>{}});
  return {
    assistant,elements,notices,spoken,engine,
    restore() { assistant.destroy(); globalThis.window=oldWindow; globalThis.document=oldDocument; globalThis.SpeechSynthesisUtterance=oldUtterance; },
  };
}

test('voice dictation uses en-IN, previews interim words, commits the final transcript, and reports denied permission', () => {
  const ctx=installBrowser();
  try {
    const {assistant,elements,notices}=ctx;
    elements.get('chat-question').value='Please check';
    elements.get('chat-mic').click();
    assert.equal(assistant.recognition.lang,'en-IN');
    assistant.recognition.onstart();
    assistant.recognition.onresult({resultIndex:0,results:[Object.assign([{transcript:'DB10256'}],{isFinal:false})]});
    assert.match(elements.get('chat-question').value,/DB10256/);
    assistant.recognition.onresult({resultIndex:0,results:[Object.assign([{transcript:'DB10256'}],{isFinal:true})]});
    assistant.recognition.onspeechend();
    assistant.recognition.onend();
    assert.equal(elements.get('chat-question').value,'Please check DB10256');

    elements.get('chat-mic').click();
    assistant.recognition.onstart();
    assistant.recognition.onerror({error:'not-allowed'});
    assistant.recognition.onend();
    assert.match(notices.at(-1)[0],/permission was denied/i);
  } finally { ctx.restore(); }
});

test('read-aloud cleans markdown, toggles Listen and Stop, and prevents briefing overlap', () => {
  const ctx=installBrowser();
  try {
    const {assistant,elements,spoken,engine}=ctx;
    const bubble=new FakeElement();
    const listen=assistant.addListenControl(bubble,'**Daily Brew**\n# Ready to help');
    listen.click();
    assert.equal(spoken.at(-1).text,'Daily Brew Ready to help');
    assert.match(listen.innerHTML,/Stop/);
    assistant.speak('Live dashboard briefing',{briefing:true});
    assert.equal(engine.canceled,1);
    assert.equal(elements.get('audio-status').hidden,false);
    elements.get('audio-status').querySelector('.audio-stop-btn').click();
    assert.equal(elements.get('audio-status').hidden,true);
    assert.match(listen.innerHTML,/Listen/);
  } finally { ctx.restore(); }
});

test('unsupported browsers disable voice and read-aloud controls with guidance', () => {
  const ctx=installBrowser({recognition:false,synthesis:false});
  try {
    assert.equal(ctx.elements.get('chat-mic').disabled,true);
    assert.match(ctx.elements.get('chat-mic').title,/not supported/i);
    assert.equal(ctx.elements.get('auto-read-toggle').disabled,true);
    const bubble=new FakeElement();
    const control=ctx.assistant.addListenControl(bubble,'Hello');
    assert.equal(control.disabled,true);
    ctx.assistant.setBriefingEnabled(true);
    assert.equal(ctx.elements.get('ops-briefing-btn').disabled,true);
    assert.match(ctx.elements.get('ops-briefing-btn').title,/read-aloud support/i);
  } finally { ctx.restore(); }
});

test('operations briefing speaks the supplied live KPI values and rejects missing metrics', () => {
  const script=buildOpsBriefing({total_orders:1024,revenue:642294,delivered:810,in_transit:144,open_tickets:12,delayed_shipments:7},3);
  assert.match(script,/1,024 total orders/);
  assert.match(script,/rupees 6,42,294/);
  assert.match(script,/12 open tickets, 7 delayed shipments/);
  assert.match(script,/3 customers with multiple open tickets/);
  assert.throws(()=>buildOpsBriefing(null,0),/Live dashboard metrics/);
});
