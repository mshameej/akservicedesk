// Admin → Branding: keep colour pickers and hex fields in sync and update the preview live.
(() => {
  const preview = document.getElementById('preview');
  const sync = (key, value) => {
    if (!/^#[0-9a-f]{6}$/i.test(value)) return;
    document.getElementById(key).value = value;
    document.getElementById(`${key}-pick`).value = value;
    preview.style.setProperty(key === 'accent' ? '--pv-accent' : '--pv-sidebar', value);
  };
  for (const key of ['accent', 'sidebar']) {
    document.getElementById(`${key}-pick`).addEventListener('input', (e) => sync(key, e.target.value));
    document.getElementById(key).addEventListener('input', (e) => sync(key, e.target.value.trim()));
  }
  document.querySelectorAll('.swatches').forEach((box) => box.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-color]');
    if (b) sync(box.dataset.target, b.dataset.color);
  }));
  const name = document.getElementById('name'); const company = document.getElementById('company');
  const update = () => {
    const pvName = document.getElementById('pv-name');
    if (pvName) pvName.textContent = name.value;
    document.getElementById('pv-title').textContent = `${name.value} · ${company.value}`;
  };
  name.addEventListener('input', update); company.addEventListener('input', update);
})();
