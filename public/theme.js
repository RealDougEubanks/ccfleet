'use strict';

// Applies the saved theme before the page is drawn. "system" follows the
// device setting.
(function theme() {
  const KEY = 'ccfleet.theme';
  const CHOICES = ['system', 'light', 'dark'];
  const root = document.documentElement;

  function read() {
    try {
      const saved = window.localStorage.getItem(KEY);
      return CHOICES.includes(saved) ? saved : 'system';
    } catch {
      return 'system'; // storage blocked: follow the device
    }
  }

  function apply(choice) {
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
  }

  apply(read());
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('theme-select');
    select.value = read();
    select.addEventListener('change', () => {
      const choice = CHOICES.includes(select.value) ? select.value : 'system';
      apply(choice);
      try {
        window.localStorage.setItem(KEY, choice);
      } catch {
        // storage blocked: the choice lasts until the page is reloaded
      }
    });
  });
})();
