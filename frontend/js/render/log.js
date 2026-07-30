// Scrolling event feed. Capped so a long run can't grow the DOM without bound.

const MAX_ENTRIES = 250;

export function createLogRenderer() {
  const list = document.getElementById('log');

  function timestamp() {
    return new Date().toLocaleTimeString([], { hour12: false });
  }

  return {
    add(message, kind = 'info') {
      const item = document.createElement('li');
      item.dataset.kind = kind;

      const time = document.createElement('span');
      time.className = 'log-time';
      time.textContent = timestamp();

      const text = document.createElement('span');
      text.className = 'log-msg';
      text.textContent = message;

      item.append(time, text);
      list.prepend(item);

      while (list.childElementCount > MAX_ENTRIES) {
        list.lastElementChild?.remove();
      }
    },

    clear() {
      list.replaceChildren();
    },
  };
}
