try {
  var s = localStorage.getItem('agy_theme');
  if (s) document.documentElement.setAttribute('data-theme', s);
} catch (e) {}
