(function () {
  'use strict';

  // Keep the deadline across reloads, scoped to this history entry.
  const history = window.history;
  const deadline = history.state?.analysisDeadline || Date.now() + 5 * 60 * 1000;
  const interval = 30000;
  if (Date.now() + interval > deadline) return;
  try {
    history.replaceState({ ...history.state, analysisDeadline: deadline }, '');
  } catch {
    // Without a persistent deadline, reloading could continue indefinitely.
    return;
  }
  const notice = document.querySelector('.pending-refresh');
  notice.hidden = false;
  window.setTimeout(function () {
    if (Date.now() <= deadline) window.location.reload();
    else notice.hidden = true;
  }, interval);
}());
