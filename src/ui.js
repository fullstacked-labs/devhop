import qrcode from 'qrcode-terminal';
import pc from 'picocolors';
import { urlHost } from './port.js';

export function printHelp(version) {
  console.log(`
${pc.bold(pc.cyan('🐇 devhop'))} ${pc.dim(`v${version}`)}
${pc.dim('Hop local web dev servers onto mobile devices with zero config.')}

${pc.bold('Usage:')}
  ${pc.green('npx devhop [target]')}          Expose dev server by port, host:port, or URL
  ${pc.green('npx devhop')}                   Auto-detect active dev server port
  ${pc.green('npx devhop <target> --no-qr')}  Expose without printing QR code
  ${pc.green('npx devhop <target> --json')}   Output tunnel metadata as JSON (for agents)
  ${pc.green('npx devhop <target> --http2')}  Use HTTP/2 transport (corporate firewall bypass)
  ${pc.green('npx devhop --help')}            Show this help message
  ${pc.green('npx devhop --version')}         Show version
  ${pc.green('npx devhop --doctor')}          Print diagnostics for bug reports

${pc.bold('Examples:')}
  ${pc.dim('$')} npx devhop 3000
  ${pc.dim('$')} npx devhop localhost:5173
  ${pc.dim('$')} npx devhop 127.0.0.1:8080
  ${pc.dim('$')} npx devhop 0.0.0.0:4321
  ${pc.dim('$')} npx devhop http://localhost:5173
`);
}

export function displayDashboard(url, targetPort, targetHost, targetProtocol, showQr, edgeLocation, preview) {
  const scheme = targetProtocol === 'https:' ? 'https' : 'http';
  // Display-only: newer cloudflared reports IATA + connection index (e.g. ARN02);
  // humans only need the airport code.
  const iata = edgeLocation && /^([A-Z]{3})\d{1,2}$/.test(edgeLocation) ? edgeLocation.slice(0, 3) : edgeLocation;
  console.clear();
  console.log('');
  console.log(pc.bold(pc.bgCyan(pc.black(' 🐇 DEVHOP '))));
  console.log('');
  console.log(`  ${pc.bold('Target:')}       ${pc.green(`${scheme}://${urlHost(targetHost)}:${targetPort}`)}`);
  console.log(`  ${pc.bold('Mobile URL:')}   ${pc.bold(pc.underline(pc.cyan(url)))}`);
  console.log(`  ${pc.yellow('⚠ Public link — anyone with it can open your dev server. Ctrl+C when done.')}`);
  if (!preview) {
    console.log(pc.dim('  … Checking the tunnel from this machine. DNS can take about a minute; the URL stays the same.'));
  } else if (preview.ready) {
    console.log(`  ${pc.green('✔')} Tunnel reachable from this machine. Target app not checked.`);
  } else {
    const problem = {
      dns: 'The tunnel hostname did not resolve from this machine',
      http: 'The tunnel did not return HTTP 200 from this machine',
      network: 'The HTTPS probe did not connect from this machine'
    }[preview.reason] ?? 'The tunnel could not be checked from this machine';
    console.log(`  ${pc.yellow(`⚠ ${problem} before the check timed out.`)}`);
    console.log(pc.yellow('    The tunnel is still open. Try the same URL on your phone; it may use different DNS.'));
    console.log(pc.yellow('    If the link fails, wait a moment and retry the same URL.'));
  }
  console.log('');
  if (edgeLocation) {
    console.log(`  ${pc.green('✔')} Connected to Cloudflare Edge [${iata}]`);
    console.log('');
  }
  if (showQr && preview) {
    console.log(pc.dim(preview.ready
      ? '  Scan with your iPhone or Android camera:'
      : '  Scan to try this URL on your phone:'));
    console.log('');
    qrcode.generate(url, { small: true }, (qr) => {
      // Explicit fg/bg colors: qrcode-terminal emits bare half-block chars, so on
      // dark themes the modules inherit a loud default color. ▀/▄/█ get white ink,
      // spaces (dark modules) get a black background — theme-independent, classic
      // white-slab QR, and stripping the ANSI leaves the characters identical.
      const styled = qr.split('\n').map((line) =>
        '  ' + pc.bgBlack(pc.white(line))
      ).join('\n');
      console.log(styled);
    });
  }

  console.log('');
  console.log(pc.dim('  Press ') + pc.bold('Ctrl+C') + pc.dim(' to stop the tunnel and disconnect.'));
  console.log('');
}
