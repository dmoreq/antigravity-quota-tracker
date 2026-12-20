(function () {
  var theme = null;
  try {
    var savedTheme = localStorage.getItem('agy_ui_theme');
    if (savedTheme === 'light' || savedTheme === 'dark') {
      theme = savedTheme;
    }
  } catch (e) {}

  if (!theme) {
    try {
      theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      theme = 'light';
    }
  }

  document.documentElement.setAttribute('data-ui-theme', theme);
})();
