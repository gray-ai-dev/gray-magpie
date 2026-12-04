// Magpie Settings → Plugins panel entry. Reads the plugin's s0rPort option
// (5328 by default, 0 disables the panel) and redirects the sandboxed frame to
// the plugin's loopback panel service while keeping Magpie's parent-frame bridge.
magpie.ready.then(async () => {
  const status = document.getElementById("status");
  let port = 5328;
  try {
    const options = await magpie.options.get();
    const given = options?.s0rPort;
    if (given !== undefined && given !== null && String(given).trim() !== "") {
      const n = Number(given);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) port = n;
    }
  } catch {
    // default port
  }
  if (port === 0) {
    status.textContent = "Gray S0R panel is disabled (s0rPort is 0).";
    return;
  }
  const to = new URL(`http://127.0.0.1:${port}/`);
  to.searchParams.set("from", location.href);
  location.replace(to.href);
});
