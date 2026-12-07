import fs from "node:fs";
import path from "node:path";
import solc from "solc";

const root = process.cwd();
const contractsDir = path.join(root, "contracts");
const outDir = path.join(root, "artifacts", "build");
fs.mkdirSync(outDir, { recursive: true });

function collectSolFiles(dir, prefix = "") {
  const sources = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(sources, collectSolFiles(full, rel));
    } else if (entry.name.endsWith(".sol")) {
      sources[rel] = { content: fs.readFileSync(full, "utf8") };
    }
  }
  return sources;
}

const sources = collectSolFiles(contractsDir);

const input = {
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    outputSelection: {
      "*": {
        "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.methodIdentifiers"],
      },
    },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));

let hasError = false;
for (const err of output.errors ?? []) {
  if (err.severity === "error") {
    hasError = true;
    console.error("ERROR:", err.formattedMessage);
  } else {
    console.warn("WARN:", err.formattedMessage);
  }
}

if (hasError) {
  process.exit(1);
}

for (const [fileName, contracts] of Object.entries(output.contracts ?? {})) {
  for (const [contractName, artifact] of Object.entries(contracts)) {
    const dest = path.join(outDir, `${contractName}.json`);
    fs.writeFileSync(
      dest,
      JSON.stringify(
        {
          contractName,
          sourceName: fileName,
          abi: artifact.abi,
          bytecode: `0x${artifact.evm?.bytecode?.object ?? ""}`,
          deployedBytecode: `0x${artifact.evm?.deployedBytecode?.object ?? ""}`,
          methodIdentifiers: artifact.evm?.methodIdentifiers ?? {},
        },
        null,
        2
      )
    );
    const willPayId = Object.entries(artifact.evm?.methodIdentifiers ?? {}).find(([sig]) =>
      sig.startsWith("willPay(")
    );
    console.log(
      `Compiled ${contractName} (${fileName})` +
        (willPayId ? ` | ${willPayId[0]} => 0x${willPayId[1]}` : "")
    );
  }
}
