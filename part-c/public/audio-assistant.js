const SPEAKER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5m-4 0h8"/></svg>';

function readableText(value) {
  return String(value ?? '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[#*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export class AudioAssistant {
  constructor({ onNotice = () => {}, onBriefing = () => {} } = {}) {
    this.onNotice = onNotice;
    this.onBriefing = onBriefing;
    this.input = document.getElementById('chat-question');
    this.micButton = document.getElementById('chat-mic');
    this.autoReadButton = document.getElementById('auto-read-toggle');
    this.briefingButton = document.getElementById('ops-briefing-btn');
    this.statusBar = document.getElementById('audio-status');
    this.autoRead = false;
    this.listening = false;
    this.recognitionRequested = false;
    this.speaking = false;
    this.briefing = false;
    this.currentControl = null;
    this.baseText = '';
    this.finalTranscript = '';
    this.interimTranscript = '';
    this.synthesis = window.speechSynthesis || null;
    this.Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
    this.recognition = this.Recognition ? new this.Recognition() : null;
    this.stopButton = null;

    this.handleMicClick = () => this.listening ? this.stopRecognition() : this.startRecognition();
    this.handleAutoReadClick = () => this.setAutoRead(!this.autoRead);
    this.handleBriefingClick = () => this.onBriefing();
    this.handleStopClick = () => this.stopSpeech();
    this.micButton.innerHTML = MIC_ICON;
    this.configureRecognition();
    this.micButton.addEventListener('click', this.handleMicClick);
    this.autoReadButton.addEventListener('click', this.handleAutoReadClick);
    this.briefingButton.addEventListener('click', this.handleBriefingClick);
    if (!this.synthesis) {
      this.autoReadButton.disabled = true;
      this.autoReadButton.title = 'Read-aloud is not supported in this browser.';
    }
  }

  configureRecognition() {
    if (!this.recognition) {
      this.micButton.disabled = true;
      this.micButton.title = 'Voice input is not supported in this browser.';
      this.micButton.setAttribute('aria-label', 'Voice input is not supported in this browser');
      return;
    }
    this.recognition.lang = 'en-IN';
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.onstart = () => {
      this.listening = true;
      this.recognitionRequested = true;
      this.micButton.classList.add('is-listening');
      this.micButton.setAttribute('aria-label', 'Stop voice dictation');
      this.micButton.title = 'Listening in English or Hinglish. Click to stop.';
      if (!this.input.closest('[data-page-content="brew-buddy"]')?.hidden) this.input.focus();
    };
    this.recognition.onresult = (event) => {
      this.interimTranscript = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const transcript = event.results[index][0]?.transcript || '';
        if (event.results[index].isFinal) this.finalTranscript += transcript;
        else this.interimTranscript += transcript;
      }
      this.input.value = this.composeTranscript(this.interimTranscript);
      this.input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    this.recognition.onspeechend = () => this.stopRecognition();
    this.recognition.onerror = (event) => {
      if (event.error === 'aborted') { this.recognitionError = true; return; }
      const messages = {
        'not-allowed': 'Microphone permission was denied. Allow microphone access in your browser to dictate.',
        'service-not-allowed': 'Speech recognition is blocked by this browser or device.',
        'no-speech': 'No speech was heard. Try again when you are ready.',
        network: 'Voice input needs a network connection. You can type your message instead.',
      };
      this.recognitionError = true;
      this.onNotice(messages[event.error] || 'Voice input stopped. You can type your message instead.', 'error');
    };
    this.recognition.onend = () => {
      const hadText = Boolean(this.finalTranscript.trim());
      this.listening = false;
      this.recognitionRequested = false;
      this.micButton.classList.remove('is-listening');
      this.micButton.setAttribute('aria-label', 'Start voice dictation');
      this.micButton.title = 'Dictate in English or Hinglish';
      this.interimTranscript = '';
      this.input.value = this.composeTranscript('');
      if (!hadText && !this.recognitionError && !this.suppressRecognitionNotice) this.onNotice('No speech was captured. Try again or type your question.', 'info');
      this.recognitionError = false;
      this.suppressRecognitionNotice = false;
      if (!this.input.closest('[data-page-content="brew-buddy"]')?.hidden) this.input.focus();
    };
  }

  composeTranscript(interim) {
    const dictated = `${this.finalTranscript}${interim}`.trim();
    return [this.baseText, dictated].filter(Boolean).join(this.baseText && dictated ? ' ' : '');
  }

  startRecognition() {
    if (!this.recognition || this.listening) return;
    this.stopSpeech();
    this.baseText = this.input.value.trim();
    this.finalTranscript = '';
    this.interimTranscript = '';
    this.recognitionError = false;
    this.recognitionRequested = true;
    try { this.recognition.start(); }
    catch { this.recognitionRequested = false; this.onNotice('Voice input could not start. Check microphone permission and try again.', 'error'); }
  }

  stopRecognition() {
    if (!this.recognition || (!this.listening && !this.recognitionRequested)) return;
    try { this.recognition.stop(); } catch { /* It may already have stopped. */ }
  }

  setAutoRead(enabled) {
    this.autoRead = Boolean(enabled && this.synthesis);
    this.autoReadButton.setAttribute('aria-pressed', String(this.autoRead));
    this.autoReadButton.querySelector('span').textContent = this.autoRead ? 'On' : 'Off';
    this.autoReadButton.classList.toggle('is-active', this.autoRead);
  }

  addListenControl(container, text) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'listen-control';
    button.innerHTML = `${SPEAKER_ICON}<span>Listen</span>`;
    button.disabled = !this.synthesis;
    if (!this.synthesis) button.title = 'Read-aloud is not supported in this browser.';
    button.addEventListener('click', () => {
      if (this.speaking && this.currentControl === button) this.stopSpeech();
      else this.speak(text, { control: button });
    });
    container.append(button);
    return button;
  }

  speak(text, { control = null, briefing = false } = {}) {
    if (!this.synthesis) {
      this.onNotice('Read-aloud is not supported in this browser.', 'error');
      return false;
    }
    const cleanText = readableText(text);
    if (!cleanText) {
      this.onNotice('There is no text available to read aloud.', 'info');
      return false;
    }
    this.stopSpeech();
    if (this.listening) this.stopRecognition();
    this.currentControl = control;
    this.briefing = briefing;
    this.speaking = true;
    this.setControlState(control, true);
    if (briefing) this.showBriefingStatus();
    try {
      const Utterance = window.SpeechSynthesisUtterance || globalThis.SpeechSynthesisUtterance;
      if (!Utterance) throw new Error('Speech synthesis is unavailable.');
      const utterance = new Utterance(cleanText);
      utterance.lang = 'en-IN';
      utterance.onend = () => this.finishSpeech();
      utterance.onerror = (event) => {
        this.finishSpeech();
        if (event.error !== 'canceled' && event.error !== 'interrupted') this.onNotice('Read-aloud could not finish. Try again.', 'error');
      };
      this.utterance = utterance;
      this.synthesis.speak(utterance);
    } catch {
      this.finishSpeech();
      this.onNotice('Read-aloud could not start in this browser. You can continue without audio.', 'error');
      return false;
    }
    return true;
  }

  setControlState(control, active) {
    if (!control) return;
    control.innerHTML = active
      ? `${SPEAKER_ICON}<span>Stop</span><span class="audio-wave" aria-hidden="true"><i></i><i></i><i></i></span>`
      : `${SPEAKER_ICON}<span>Listen</span>`;
  }

  showBriefingStatus() {
    this.statusBar.innerHTML = '<span>Playing Daily Ops Briefing…</span><span class="equalizer" aria-hidden="true"><i></i><i></i><i></i><i></i></span><button type="button" class="audio-stop-btn">Stop</button>';
    this.statusBar.hidden = false;
    this.stopButton = this.statusBar.querySelector('.audio-stop-btn');
    this.stopButton.addEventListener('click', this.handleStopClick);
  }

  finishSpeech() {
    this.setControlState(this.currentControl, false);
    this.currentControl = null;
    this.speaking = false;
    this.briefing = false;
    this.utterance = null;
    if (this.stopButton) this.stopButton.removeEventListener('click', this.handleStopClick);
    this.stopButton = null;
    this.statusBar.hidden = true;
    this.statusBar.replaceChildren();
  }

  stopSpeech() {
    if (this.synthesis && (this.speaking || this.synthesis.speaking || this.synthesis.pending)) this.synthesis.cancel();
    this.finishSpeech();
  }

  stopAll() {
    if (this.listening || this.recognitionRequested) {
      this.suppressRecognitionNotice = true;
      try { this.recognition.abort(); } catch { /* Recognition may already be idle. */ }
      this.listening = false;
      this.micButton.classList.remove('is-listening');
      this.micButton.setAttribute('aria-label', 'Start voice dictation');
      this.micButton.title = 'Dictate in English or Hinglish';
    }
    this.stopSpeech();
  }

  destroy() {
    this.stopAll();
    this.micButton.removeEventListener('click', this.handleMicClick);
    this.autoReadButton.removeEventListener('click', this.handleAutoReadClick);
    this.briefingButton.removeEventListener('click', this.handleBriefingClick);
    if (this.recognition) this.recognition.onstart = this.recognition.onresult = this.recognition.onspeechend = this.recognition.onerror = this.recognition.onend = null;
  }

  setBriefingEnabled(enabled) {
    this.briefingButton.disabled = !enabled || !this.synthesis;
    this.briefingButton.title = !this.synthesis
      ? 'Ops Briefing needs read-aloud support from this browser.'
      : enabled ? 'Read a spoken summary of the latest dashboard data.' : 'The briefing is available after live dashboard data loads.';
  }
}
