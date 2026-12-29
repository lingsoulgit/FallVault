import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pageForm } from '../src/content/form.ts';

const origin = 'https://account.example.org';
const creds = { username: 'alice', password: 'dummy' };

export function fixture(html, func = pageForm) {
  const { window } = new JSDOM(html, { url: origin, runScripts: 'outside-only', pretendToBeVisual: true });
  window.HTMLInputElement.prototype.getBoundingClientRect = () => ({
    width: 120, height: 40, left: 10, top: 10, right: 130, bottom: 50,
  });
  const run = window.eval('(' + func.toString() + ')');
  return { run, window, inputs: [...window.document.querySelectorAll('input')] };
}

test('isolated function fills one login, emits input/change and never submits', () => {
  const { run, inputs, window } = fixture('<form><input type=email><input type=password><button>Login</button></form>');
  const events = [];
  for (const type of ['input', 'change', 'submit']) window.document.addEventListener(type, () => events.push(type));
  assert.equal(run(origin).login, 'login');
  assert.equal(run(origin + '.invalid', 'login', creds).filled, false);
  assert.deepEqual(events, []);
  assert.equal(run(origin, 'login', creds).filled, true);
  assert.deepEqual(inputs.map(el => el.value), ['alice', 'dummy']);
  assert.deepEqual(events, ['input', 'change', 'input', 'change']);
});

test('separate login and OTP steps including segmented codes', () => {
  for (const [html, mode, expected] of [
    ['<input autocomplete=username>', 'username', 'alice'],
    ['<input type=password>', 'password', 'dummy'],
    ['<input autocomplete=one-time-code>', 'otp', '001234'],
    ['<input name=otp maxlength=1>' + '<input maxlength=1>'.repeat(5), 'otp', '001234'],
    ['<div>' + '<input maxlength=1>'.repeat(6) + '</div>', 'otp', '001234'],
    ['<input maxlength=1><div><input maxlength=1></div><input maxlength=1><span><input maxlength=1></span>' +
      '<input maxlength=1><input maxlength=1>', 'otp', '001234'],
  ]) {
    const { run, inputs } = fixture(html);
    assert.equal(run(origin, mode, { ...creds, otp: '001234' }).filled, true);
    assert.equal(inputs.map(i => i.value).join(''), expected);
  }
});

function otpWidget() {
  const f = fixture('<form><div class="verify-code-wrapper">' +
    '<div class="code-box"><span></span></div>'.repeat(6) +
    '<input class="hidden-input" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" ' +
    'style="position:absolute;width:100%;height:100%;opacity:0;pointer-events:none"></div></form>');
  const boxes = [...f.window.document.querySelectorAll('.code-box')];
  const rect = (left, width) => ({ left, width, right: left + width, top: 30, height: 56, bottom: 86 });
  const input = f.inputs[0];
  input.getBoundingClientRect = () => rect(20, 348);
  boxes.forEach((box, i) => { box.getBoundingClientRect = () => rect(20 + i * 60, 48); });
  return { ...f, input, boxes };
}

test('one transparent OTP input over six visible boxes receives the entire code once', () => {
  const { run, input } = otpWidget();
  const updates = [];
  input.addEventListener('input', () => updates.push(input.value));
  assert.equal(run(origin).otp, true);
  assert.equal(run(origin).login, null);
  assert.deepEqual(updates, []);
  assert.equal(run(origin, 'otp', { otp: '001234' }).filled, true);
  assert.deepEqual(updates, ['001234']);
});

test('an invisible field needs an intact, visible, same-origin OTP widget at fill time', () => {
  for (const change of [
    input => { input.autocomplete = 'off'; },
    input => { input.type = 'password'; },
    input => { input.disabled = true; },
    input => { input.readOnly = true; },
    input => { input.parentElement.style.opacity = '0'; },
    input => { input.form.action = 'https://other.example/'; },
    (_, boxes) => boxes[0].remove(),
    (_, boxes) => { boxes[1].style.visibility = 'hidden'; },
    (_, boxes) => { boxes[2].getBoundingClientRect = () => ({ left: 500, top: 30, width: 48, height: 56 }); },
  ]) {
    const { run, input, boxes } = otpWidget();
    assert.equal(run(origin).otp, true);
    change(input, boxes);
    assert.equal(run(origin).otp, false, String(change));
    assert.equal(run(origin, 'otp', { otp: '001234' }).filled, false);
    assert.equal(input.value, '');
  }
});

test('reject invisible, disabled, ambiguous, registration and cross-origin inputs', () => {
  for (const html of [
    '<input type=password hidden>', '<input type=password readonly>', '<input type=password disabled>',
    '<div style="opacity:0"><input type=password></div>', '<input type=password><input type=password>',
    '<input type=password autocomplete=new-password>',
    '<form action="https://other.example"><input type=password></form>',
    '<form id=f><input type=password></form><button form=f formaction="https://other.example"></button>',
    '<form><input type=password><button formaction="http://account.example.org"></button></form>',
  ]) {
    const { run, inputs } = fixture(html);
    assert.equal(run(origin).login, null, html);
    assert.equal(run(origin, 'password', creds).filled, false, html);
    assert.ok(inputs.every(el => !el.value));
  }
});

test('recognise a single unlabelled text input in a login form, skip unrelated text', () => {
  const plain = fixture('<form><input><input type=password></form>');
  assert.equal(plain.run(origin, 'login', creds).filled, true);
  assert.deepEqual(plain.inputs.map(i => i.value), ['alice', 'dummy']);
  const other = fixture('<form><input name=promo><input type=password></form>');
  assert.equal(other.run(origin).login, 'password');
});

test('recheck password target after username events', () => {
  const { run, inputs } = fixture('<input name=username><input type=password>');
  inputs[0].addEventListener('input', () => { inputs[1].type = 'text'; });
  assert.equal(run(origin, 'login', creds).filled, false);
  assert.equal(inputs[1].value, '');
});

test('manual capture only reads the current visible local login when explicitly requested', () => {
  const { run, window } = fixture('<form><input name=username value=alice><input type=password value=dummy>' +
    '<input type=password autocomplete=one-time-code value=123456></form>');
  assert.equal(run(origin).captured, undefined);
  assert.equal(run('https://other.example', 'capture').captured, undefined);
  assert.deepEqual({ ...run(origin, 'capture').captured }, { ...creds, title: '', changing: false });
  window.close();
});

test('manual capture takes the current page title within the desktop limit without splitting emoji', () => {
  const { run, window } = fixture('<title>  登录 - Example  </title>');
  assert.equal(run(origin, 'capture').captured.title, '登录 - Example');
  window.document.title = 'x'.repeat(255) + '🌐';
  assert.equal(run(origin, 'capture').captured.title, 'x'.repeat(255));
  window.close();
});

test('manual capture recognises a new password and rejects ambiguous or mismatched values', () => {
  for (const [markup, expected] of [
    ['<input type=password autocomplete=current-password value=before>' +
      '<input type=password autocomplete=new-password value=after><input type=password autocomplete=new-password value=after>', 'after'],
    ['<input type=password name=oldPassword value=before><input type=password name=newPassword value=after>' +
      '<input type=password name=confirmPassword value=wrong>', ''],
    ['<input type=password name=oldPassword value=before>', ''],
    ['<input type=password value=a><input type=password value=b>', ''],
    ['<input type=password autocomplete=one-time-code value=123456>', ''],
    ['<form action="https://other.example"><input type=password value=wrong></form>', ''],
    ['<input type=password hidden value=wrong>', ''],
  ]) {
    const { run, window } = fixture(markup);
    assert.equal(run(origin, 'capture').captured.password, expected);
    window.close();
  }
});
