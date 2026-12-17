require("dotenv").config({ quiet: true });

const { ingestKnowledge } = require("../services/ragService");

const main = async () => {
  await ingestKnowledge({ logProgress: true });
  console.log("Knowledge index created successfully.");
};

main().catch((error) => {
  console.error(`Knowledge ingestion failed: ${error.message}`);
  process.exitCode = 1;
});
