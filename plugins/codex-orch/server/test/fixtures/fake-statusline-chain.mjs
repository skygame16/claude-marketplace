let input = "";
for await (const chunk of process.stdin) input += chunk;
if (process.argv.includes("--hang")) {
  setInterval(() => {}, 1000);
} else {
  const data = JSON.parse(input);
  console.log(`chaîne ${data.session_id}`);
}
