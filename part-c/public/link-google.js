const form = document.getElementById('google-link-form');
const email = document.getElementById('link-email');
const error = document.getElementById('link-error');
const success = document.getElementById('link-success');
const submit = document.getElementById('google-link-submit');

function csrfToken() {
  return document.cookie.split('; ').find((part) => part.startsWith('dailybrew_csrf='))?.slice('dailybrew_csrf='.length) || '';
}

try {
  const response = await fetch('/api/auth/google/link-intent', { credentials: 'same-origin' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'This linking request expired. Start again from sign in.');
  email.textContent = `Verified Google email: ${result.email}`;
  submit.disabled = false;
} catch (failure) {
  email.textContent = 'This secure linking request is unavailable.';
  error.textContent = failure.message;
  error.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  success.hidden = true;
  submit.disabled = true;
  submit.textContent = 'Verifying…';
  try {
    const response = await fetch('/api/auth/google/link', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken() },
      body: JSON.stringify({ currentPassword: document.getElementById('current-password').value }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not link this Google account.');
    form.reset();
    success.textContent = 'Google account linked. Opening your workspace…';
    success.hidden = false;
    window.setTimeout(() => window.location.assign('/'), 350);
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
    submit.disabled = false;
    submit.textContent = 'Verify and link Google';
  }
});
