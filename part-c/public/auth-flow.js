const form = document.querySelector('[data-auth-form]');
const message = document.getElementById('flow-message');
const button = form?.querySelector('[type="submit"]');
const emailInput = document.querySelector('[name="email"]');
if (emailInput) emailInput.value = new URLSearchParams(location.search).get('email') || '';

const passwordStrong = (value) => value.length >= 12 && value.length <= 128
  && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value) && /[^A-Za-z0-9]/.test(value) && !/\s/.test(value);

for (const toggle of document.querySelectorAll('[data-password-toggle]')) {
  toggle.addEventListener('click', () => {
    const input = document.getElementById(toggle.dataset.passwordToggle);
    input.type = input.type === 'password' ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(input.type === 'text'));
    toggle.textContent = input.type === 'text' ? 'Hide' : 'Show';
  });
}

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  message.hidden = true;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Please wait…';
  const values = Object.fromEntries(new FormData(form));
  const endpoint = form.dataset.endpoint;
  const payload = { ...values };
  if (form.dataset.kind === 'register') {
    payload.termsAccepted = form.elements.termsAccepted.checked;
    if (!passwordStrong(payload.password)) {
      message.textContent = 'Use 12–128 characters with uppercase, lowercase, a number, and a symbol, with no spaces.';
      message.hidden = false;
      button.disabled = false;
      button.textContent = label;
      return;
    }
    if (payload.password !== values.confirmPassword) {
      message.textContent = 'The passwords do not match.';
      message.hidden = false;
      button.disabled = false;
      button.textContent = label;
      return;
    }
    delete payload.confirmPassword;
  }
  if (form.dataset.kind === 'reset' && !passwordStrong(payload.password)) {
    message.textContent = 'Use 12–128 characters with uppercase, lowercase, a number, and a symbol, with no spaces.';
    message.hidden = false;
    button.disabled = false;
    button.textContent = label;
    return;
  }
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const result = response.status === 204 ? {} : await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not complete this request.');
    message.className = 'flow-message success';
    message.textContent = result.message || 'Request complete.';
    message.hidden = false;
    if (form.dataset.kind === 'register') {
      setTimeout(() => location.assign(`/verify-email.html?email=${encodeURIComponent(values.email)}`), 900);
    } else if (form.dataset.kind === 'verify') {
      setTimeout(() => location.assign('/login.html?verified=1'), 1100);
    } else if (form.dataset.kind === 'reset') {
      form.reset();
    }
  } catch (error) {
    message.className = 'flow-message error';
    message.textContent = error.message;
    message.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

document.querySelector('[data-resend-verification]')?.addEventListener('click', async () => {
  message.hidden = true;
  try {
    const response = await fetch('/api/auth/resend-verification', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailInput?.value || '' }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    message.className = 'flow-message success';
    message.textContent = result.message;
  } catch (error) {
    message.className = 'flow-message error';
    message.textContent = error.message;
  }
  message.hidden = false;
});
