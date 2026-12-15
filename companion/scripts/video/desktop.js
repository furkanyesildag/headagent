// The made-up desktop's reactions, called by scripts/video.mjs on its timeline.
/* eslint-env browser */

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

window.desk = {
  /** Where an element's middle is, in page pixels. */
  at(id, ox = 0.5, oy = 0.5) {
    const r = $(id).getBoundingClientRect();
    return { x: Math.round(r.left + r.width * ox), y: Math.round(r.top + r.height * oy) };
  },
  hideIntro() { $('intro').classList.add('hide'); },
  showOutro() { $('outro').classList.remove('hide'); },
  hold(on) {
    $('hud').classList.toggle('held', on);
    $('hudLabel').textContent = on ? 'Listening' : 'Hold to talk';
  },
  async say(text, ms) {
    $('said').classList.add('show');
    const words = text.split(' ');
    for (let i = 1; i <= words.length; i++) {
      $('saidText').textContent = words.slice(0, i).join(' ');
      await sleep(ms / words.length);
    }
  },
  unsay() { $('said').classList.remove('show'); },
  focusInput() { $('newTask').classList.add('focus'); },
  async type(text, ms) {
    const box = $('newTask');
    box.classList.add('has');
    for (let i = 1; i <= text.length; i++) { $('typed').textContent = text.slice(0, i); await sleep(ms / text.length); }
  },
  press(id) { $(id).classList.add('press'); setTimeout(() => $(id).classList.remove('press'), 160); },
  addTask(text) {
    const li = document.createElement('li');
    li.className = 'fresh';
    li.innerHTML = '<span class="box"></span><span class="txt"></span><span class="tag new">new</span>';
    li.querySelector('.txt').textContent = text;
    $('list').append(li);
    $('typed').textContent = '';
    $('newTask').classList.remove('has', 'focus');
    $('meta').textContent = '4 open · due Friday';
  },
  check(id) { $(id).classList.add('done'); $('meta').textContent = '3 open · 1 done · due Friday'; },
  sent() { $('mail').classList.add('is-sent'); },
  closeMail() { $('mail').classList.add('gone'); },
  you(x, y, show = true) {
    const y_ = $('you');
    y_.classList.toggle('show', show);
    y_.style.transition = 'opacity 0.3s, transform 0.7s cubic-bezier(0.3, 0.7, 0.2, 1)';
    y_.style.transform = `translate(${x - 5}px, ${y - 2}px)`;
  },
  youJump(x, y) { const y_ = $('you'); y_.style.transition = 'none'; y_.style.transform = `translate(${x - 5}px, ${y - 2}px)`; },
  /** Send the overlay page a message, as the app's main process would. */
  overlay(msg) { $('overlay').contentWindow.postMessage(msg, '*'); },
};
