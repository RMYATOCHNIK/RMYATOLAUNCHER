const text = document.getElementById('text');
const bar = document.getElementById('bar');

// Главный процесс присылает состояние обновления, а заставка его показывает.
window.rmyato.on('update:status', (s) => {
  switch (s.state) {
    case 'checking':
      text.textContent = 'Проверка обновлений...';
      bar.classList.add('indet');
      break;
    case 'none':
      text.textContent = 'У вас последняя версия';
      break;
    case 'available':
      text.textContent = `Найдена версия ${s.version}`;
      break;
    case 'downloading':
      text.textContent = `Загрузка обновления: ${s.percent}%`;
      bar.classList.remove('indet');
      bar.style.width = `${s.percent}%`;
      break;
    case 'ready':
      text.textContent = `Установка версии ${s.version}...`;
      bar.classList.remove('indet');
      bar.style.width = '100%';
      break;
    case 'error':
      text.textContent = 'Обновления недоступны, запуск...';
      break;
  }
});