const form = document.getElementById('login-form');
const error = document.getElementById('login-error');
const notice = document.getElementById('login-notice');
const submit = document.getElementById('login-submit');
const googleTerms = document.getElementById('google-terms');
const googleButton = document.getElementById('google-signin');

const params = new URLSearchParams(window.location.search);
if (params.get('verified') === '1') {
  notice.textContent = 'Email verified. Your account is active; sign in to continue.';
  notice.hidden = false;
}
const oauthErrors = {
  google_unavailable: 'Google sign-in is not configured for this workspace.',
  google_state: 'Google sign-in expired or could not be verified. Please try again.',
  google_cancelled: 'Google sign-in was cancelled. Try again when ready.',
  google_identity: 'Google could not verify this sign-in. Please try again.',
  account_link_required: 'This email already has a Daily Brew account. Verify the Google sign-in, then confirm the current Daily Brew password on the secure linking page.',
  google_link_conflict: 'That Google account is already linked to another Daily Brew account.',
};
if (oauthErrors[params.get('error')]) {
  error.textContent = oauthErrors[params.get('error')];
  error.hidden = false;
}

try {
  const response = await fetch('/api/auth/session');
  const session = await response.json();
  if (session.authenticated) window.location.replace('/');
} catch { /* Keep the sign-in form available when the server is reconnecting. */ }

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  error.hidden = true;
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('login-email').value,
        password: document.getElementById('login-password').value,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      if (result.code === 'EMAIL_NOT_VERIFIED') {
        window.location.assign(`/verify-email.html?email=${encodeURIComponent(document.getElementById('login-email').value)}`);
        return;
      }
      if (result.accountStatus === 'pending_approval') return window.location.assign('/pending-approval.html');
      if (result.accountStatus === 'rejected') return window.location.assign('/account-rejected.html');
      if (result.accountStatus === 'suspended') return window.location.assign('/account-suspended.html');
      throw new Error(result.error || 'Could not sign in. Try again.');
    }
    window.location.assign('/');
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Sign in';
  }
});

googleButton.addEventListener('click', () => {
  if (!googleTerms.checked) {
    error.textContent = 'Accept the terms before continuing with Google.';
    error.hidden = false;
    googleTerms.focus();
    return;
  }
  window.location.assign('/api/auth/google/start?terms=accepted');
});
