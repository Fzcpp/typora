globalThis.__case = 'touch-scroll';
const status = document.getElementById('status');
let clicks = 0;
for (const row of document.querySelectorAll('#list .row')) {
  row.addEventListener('click', () => {
    clicks += 1;
    if (status) {
      status.setAttribute('data-clicks', String(clicks));
      status.classList.add('clicked');
    }
  });
}
if (status) status.setAttribute('data-clicks', '0');
