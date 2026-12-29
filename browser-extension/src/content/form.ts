import type { Fields, FillMode } from '../../../shared/browser.ts';

export type Captured = { title: string; username: string; password: string; changing: boolean };
export type PageForm = { login: Exclude<FillMode, 'otp'> | null; otp: boolean; filled: boolean; captured?: Captured };

// Chrome serialises this function. Keep everything it needs inside its body.
export function pageForm(origin: string, mode?: FillMode | 'capture', values?: Fields): PageForm {
  const result: PageForm = { login: null, otp: false, filled: false };
  const safe = () => window.top === window && location.protocol === 'https:' &&
    location.origin === origin && document.visibilityState === 'visible';
  if (!safe()) return result;

  const autocomplete = (el: HTMLInputElement, name: string) => el.autocomplete.split(/\s+/).includes(name);

  // Some OTP widgets display the digits in separate boxes under one transparent input.
  function otpOverlay(input: HTMLInputElement, rect: DOMRect) {
    if (input.type !== 'text' || input.inputMode !== 'numeric' || !autocomplete(input, 'one-time-code') ||
        ![6, 8].includes(input.maxLength) || !input.parentElement) return false;
    const boxes = Array.from(input.parentElement.children).filter(el => el !== input);
    return boxes.length === input.maxLength && boxes.every(box => {
      if (!box.matches('div,span') || box.matches('[hidden],[inert],[aria-hidden="true"]') ||
          box.querySelector('input,textarea,select,button')) return false;
      const style = getComputedStyle(box);
      const r = box.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      return style.display !== 'none' && style.visibility === 'visible' && Number.parseFloat(style.opacity) !== 0 &&
        r.width >= 8 && r.height >= 8 && x >= Math.max(rect.left, 0) && x < Math.min(rect.right, innerWidth) &&
        y >= Math.max(rect.top, 0) && y < Math.min(rect.bottom, innerHeight);
    });
  }

  function visible(input: HTMLInputElement) {
    if (input.disabled || input.readOnly || input.matches(':disabled') ||
        input.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const rect = input.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8 || rect.right <= 0 || rect.bottom <= 0 ||
        rect.left >= innerWidth || rect.top >= innerHeight) return false;
    for (let el: Element | null = input; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility !== 'visible') return false;
      if (Number.parseFloat(style.opacity) === 0 &&
          (el !== input || style.position !== 'absolute' || !otpOverlay(input, rect))) return false;
    }
    return true;
  }

  function localForm(input: HTMLInputElement) {
    const form = input.form;
    if (!form) return true;
    try {
      const action = form.getAttribute('action') || location.href;
      return new URL(action, document.baseURI).origin === origin &&
        Array.from(form.elements).every(el => !el.hasAttribute('formaction') ||
          new URL(el.getAttribute('formaction') || location.href, document.baseURI).origin === origin);
    } catch {
      return false;
    }
  }

  const inputs = Array.from(document.querySelectorAll('input')).filter(input =>
    /^(text|email|password|tel|number)$/.test(input.type) && visible(input) && localForm(input));
  const hint = (el: HTMLInputElement) => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'),
    ...Array.from(el.labels || [], label => label.textContent)].join(' ');
  const isOtp = (el: HTMLInputElement) => autocomplete(el, 'one-time-code') ||
    /(?:totp|otp|two.?factor|2fa|mfa|authenticator|verification.?code|security.?code|动态码|验证码|验证器)/i.test(hint(el));
  const passwords = inputs.filter(el => el.type === 'password' && !isOtp(el));
  const password = passwords.length === 1 && !autocomplete(passwords[0], 'new-password') &&
    !/confirm|repeat|new.?pass|确认密码|新密码/i.test(hint(passwords[0])) ? passwords[0] : null;
  // Read values only on an explicit click on “保存账号”. Never infer the new
  // password by field position when a page also asks for the old password.
  let source = password;
  let changing = false;
  if (mode === 'capture') {
    const repeated = (el: HTMLInputElement) => /confirm|repeat|retype|确认|重复|再次/i.test(hint(el));
    const old = (el: HTMLInputElement) => /(?:old|current).?(?:pass|pwd)|旧密码|原密码|当前密码/i.test(hint(el));
    const fresh = passwords.filter(el => !old(el) && !autocomplete(el, 'current-password') &&
      (autocomplete(el, 'new-password') || /new.?(?:pass|pwd)|新密码/i.test(hint(el))));
    if (fresh.length) {
      changing = true;
      const primary = fresh.filter(el => !repeated(el));
      const next = primary[0];
      const others = passwords.filter(el => el !== next && !old(el) && !autocomplete(el, 'current-password'));
      source = next && passwords.every(el => el.form === next.form) && others.length <= 1 &&
        others.every(el => (repeated(el) || fresh.includes(el)) && el.value === next.value) ? next : null;
    } else if (source && (old(source) || repeated(source))) source = null;
  }
  const candidates = inputs.filter(el => el.type !== 'password' && !isOtp(el) &&
    (!source || (el.form === source.form && inputs.indexOf(el) < inputs.indexOf(source))));
  const users = candidates.filter(el => el.type === 'email' || autocomplete(el, 'username') ||
    /user|e-?mail|account|login|phone|mobile|账号|账户|邮箱|用户|手机/i.test(hint(el)));
  const plainLogin = source?.form && candidates.length === 1 && candidates[0].type === 'text' &&
    !hint(candidates[0]).trim() && !candidates[0].autocomplete;
  const user = users.length === 1 ? users[0] : plainLogin ? candidates[0] : null;
  if (mode === 'capture') {
    if (safe()) result.captured = {
      title: document.title.trim().slice(0, 256).replace(/[\uD800-\uDBFF]$/, '').trimEnd(),
      username: user?.value.trim() || '', password: source?.value || '', changing,
    };
    return result;
  }
  if (password) result.login = user ? 'login' : 'password';
  else if (!passwords.length && user) result.login = 'username';

  let codes = inputs.filter(isOtp);
  if (codes.length && codes[0].maxLength === 1) {
    const first = codes[0];
    const group = inputs.filter(el => el.form === first.form && el.maxLength === 1 && el.type !== 'password');
    if (group[0] === first && codes.every(el => group.includes(el))) codes = group;
  }
  if (!codes.length) {
    const singleCharacterInputs = inputs.filter(el => el.maxLength === 1 && el.type !== 'password');
    if ([6, 8].includes(singleCharacterInputs.length)) codes = singleCharacterInputs;
  }
  if (!codes.length) {
    const groups = new Map<Element, HTMLInputElement[]>();
    for (const input of inputs.filter(el => el.maxLength === 1 && el.type !== 'password')) {
      const owner = input.form || input.parentElement || document.body;
      const group = groups.get(owner) || [];
      group.push(input);
      groups.set(owner, group);
    }
    const segmented = [...groups.values()].find(group => [6, 8].includes(group.length));
    if (segmented) codes = segmented;
  }
  result.otp = (codes.length === 1 && codes[0].maxLength !== 1) ||
    ([6, 8].includes(codes.length) && codes.every(el => el.maxLength === 1 && el.form === codes[0].form));
  if (!values || !mode) return result;

  function set(input: HTMLInputElement, value: string) {
    if (!safe() || !input.isConnected || !visible(input) || !localForm(input) ||
        (input.maxLength >= 0 && value.length > input.maxLength)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) return false;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value === value;
  }

  if (mode === 'otp' && result.otp && values.otp && /^\d{6,8}$/.test(values.otp)) {
    const code = values.otp;
    result.filled = codes.length === 1 ? set(codes[0], code) :
      codes.length === code.length && codes.every((el, i) => set(el, code[i]));
  } else if (mode === result.login) {
    if (user && values.username && !set(user, values.username)) return result;
    if (password && values.password) {
      if (password.type === 'password' && !autocomplete(password, 'new-password')) {
        result.filled = set(password, values.password);
      }
    } else result.filled = !!(user && values.username);
  }
  return result;
}
