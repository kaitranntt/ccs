// Send only the session ID to this launch. Hook stdout belongs to Claude.
const net = require('node:net');
const pipe = process.env.CCS_RESUME_PIPE;
if (!pipe) process.exit(0);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.length > 65536) process.exit(0);
});
process.stdin.on('end', () => {
  try {
    const { session_id, hook_event_name, agent_id } = JSON.parse(input);
    if (hook_event_name !== 'SessionStart' || agent_id || typeof session_id !== 'string') return;
    const client = net.createConnection({ path: pipe }, () => client.end(session_id));
    client.setTimeout(1000, () => client.destroy());
    client.on('error', () => client.destroy());
  } catch {
    // A missing listener or malformed hook must not interrupt Claude.
  }
});
