const log = require('loglevel');
const dhive = require('@hiveio/dhive');
const { Queue } = require('../libs/Queue');
const { Transaction } = require('../libs/Transaction');
const { IPC } = require('../libs/IPC');
const { Database } = require('../libs/Database');
const { formatNodeFetchAverage } = require('../libs/util/streamerStats');
const BC_PLUGIN_NAME = require('./Blockchain.constants').PLUGIN_NAME;
const BC_PLUGIN_ACTIONS = require('./Blockchain.constants').PLUGIN_ACTIONS;

const PLUGIN_PATH = require.resolve(__filename);
const { PLUGIN_NAME, PLUGIN_ACTIONS } = require('./Streamer.constants');

const ipc = new IPC(PLUGIN_NAME);
let client = null;
let clients = null;
let database = null;
class ForkException {
  constructor(message) {
    this.error = 'ForkException';
    this.message = message;
  }
}

// Streamer config
let antiForkBufferMaxSize = 2;
let maxQps = 1;
let lookaheadBufferSize = 5;
let useBlockApi = false;
let nodeFailureThreshold = 2;
let nodeCooldownMs = 30000;
let adaptiveQps = false;
let adaptiveQpsMax = 2;
let dynamicLookaheadBuffer = false;
let dynamicLookaheadBufferMaxSize = 50;
// End Streamer config

let currentHiveBlock = 0;
let hiveHeadBlockNumber = 0;
let stopStream = false;
let buffer = null; // initialized by init()
let chainIdentifier = '';
let blockStreamerHandler = null;
let updaterGlobalPropsHandler = null;
let lastBlockSentToBlockchain = 0;

// For block prefetch mechanism
let capacity = 0;
let currentQps = maxQps;
let totalInFlightRequests = 0;
const inFlightRequests = {};
const pendingRequests = [];
const totalRequests = {};
const totalTime = {};
const nodeFailureCount = {};
const nodeCooldownUntil = {};
const nodeLastFailureAt = {};
let streamNodeOrder = [];
let lookaheadStartIndex = 0;
let lookaheadStartBlock = currentHiveBlock;
let blockLookaheadBuffer = null; // initialized by init()

const getCurrentBlock = () => currentHiveBlock;

const getSyncLag = () => {
  if (hiveHeadBlockNumber <= 0 || currentHiveBlock <= 0) return null;
  return Math.max(0, hiveHeadBlockNumber - currentHiveBlock);
};

const stop = () => {
  stopStream = true;
  if (blockStreamerHandler) clearTimeout(blockStreamerHandler);
  if (updaterGlobalPropsHandler) clearTimeout(updaterGlobalPropsHandler);
  if (database) database.close();
  return lastBlockSentToBlockchain;
};

const translateAsset = (asset) => {
  if (asset.nai === "@@000000021") {
    return (parseInt(asset.amount)/1000).toFixed(3) + " HIVE";
  } else if (asset.nai === "@@000000013") {
    return (parseInt(asset.amount)/1000).toFixed(3) + " HBD";
  }
  throw new Error("Unhandled asset: " + asset.nai);
}

const allowedJsonMetaFields = ['app', 'tags', 'ssc'];

// parse the transactions found in a Hive block
const parseTransactions = (refBlockNumber, block) => {
  const newTransactions = [];
  const transactionsLength = block.transactions.length;

  for (let i = 0; i < transactionsLength; i += 1) {
    const nbOperations = block.transactions[i].operations.length;
    for (let indexOp = 0; indexOp < nbOperations; indexOp += 1) {
      const operation = block.transactions[i].operations[indexOp];
      const operationType = useBlockApi ? operation.type.replace('_operation', '') : operation[0];
      const operationValue = useBlockApi ? operation.value : operation[1];

      if (operationType === 'custom_json'
        || operationType === 'transfer'
        || operationType === 'comment'
        || operationType === 'comment_options'
        || operationType === 'vote'
      ) {
        try {
          let id = null;
          let sender = null;
          let recipient = null;
          let amount = null;
          let permlink = null;
          let sscTransactions = [];
          let isSignedWithActiveKey = null;

          if (operationType === 'custom_json') {
            id = operationValue.id; // eslint-disable-line prefer-destructuring
            if (operationValue.required_auths.length > 0) {
              sender = operationValue.required_auths[0]; // eslint-disable-line
              isSignedWithActiveKey = true;
            } else {
              sender = operationValue.required_posting_auths[0]; // eslint-disable-line
              isSignedWithActiveKey = false;
            }
            let jsonObj = JSON.parse(operationValue.json); // eslint-disable-line
            sscTransactions = Array.isArray(jsonObj) ? jsonObj : [jsonObj];
          } else if (operationType === 'transfer') {
            isSignedWithActiveKey = true;
            sender = operationValue.from;
            recipient = operationValue.to;
            amount = operationValue.amount; // eslint-disable-line prefer-destructuring
            if (useBlockApi) {
              amount = translateAsset(amount);
            }
            const transferParams = JSON.parse(operationValue.memo);
            id = transferParams.id; // eslint-disable-line prefer-destructuring
            // multi transactions is not supported for the Hive transfers
            if (Array.isArray(transferParams.json) && transferParams.json.length === 1) {
              sscTransactions = transferParams.json;
            } else if (!Array.isArray(transferParams.json)) {
              sscTransactions = [transferParams.json];
            }
          } else if (operationType === 'comment') {
            sender = operationValue.author;
            const commentMeta = operationValue.json_metadata !== '' ? JSON.parse(operationValue.json_metadata) : null;
            if (refBlockNumber > 83680408 && commentMeta) {
              Object.keys(commentMeta).forEach(k => {
                if (allowedJsonMetaFields.indexOf(k) === -1) {
                  delete commentMeta[k];
                }
              });
            }

            if (commentMeta && commentMeta.ssc) {
              id = commentMeta.ssc.id; // eslint-disable-line prefer-destructuring
              sscTransactions = commentMeta.ssc.transactions;
              permlink = operationValue.permlink; // eslint-disable-line prefer-destructuring
            } else {
              try {
                const commentBody = JSON.parse(operationValue.body);
                id = commentBody.id; // eslint-disable-line prefer-destructuring
                sscTransactions = Array.isArray(commentBody.json)
                  ? commentBody.json : [commentBody.json];
              } catch (e) {
                // If this fails to parse, treat as a comment op, only after specified block
                if (refBlockNumber >= 54106800) {
                  id = `ssc-${chainIdentifier}`;
                  permlink = operationValue.permlink; // eslint-disable-line prefer-destructuring
                  sscTransactions = [
                    {
                      contractName: 'comments',
                      contractAction: 'comment',
                      contractPayload: {
                        author: operationValue.author,
                        jsonMetadata: commentMeta,
                        parentAuthor: operationValue.parent_author,
                        parentPermlink: operationValue.parent_permlink,
                      },
                    },
                  ];
                }
              }
            }
          } else if (operationType === 'comment_options') {
            id = `ssc-${chainIdentifier}`;
            sender = 'null';
            permlink = operationValue.permlink; // eslint-disable-line prefer-destructuring

            const extensions = operationValue.extensions; // eslint-disable-line prefer-destructuring
            let beneficiaries = [];
            if (extensions
              && extensions[0] && extensions[0].length > 1
              && extensions[0][1].beneficiaries) {
              beneficiaries = extensions[0][1].beneficiaries; // eslint-disable-line
            } else if (extensions
              && extensions[0] && extensions[0].value
              && extensions[0].value.beneficiaries) {
              beneficiaries = extensions[0].value.beneficiaries; // eslint-disable-line
            }
            let maxAcceptedPayout = operationValue.max_accepted_payout;
            if (useBlockApi) {
              const fixBeneficiaries = [];
              beneficiaries.forEach((b) => fixBeneficiaries.push({ "account": b.account, "weight": b.weight }));
              beneficiaries = fixBeneficiaries;
              maxAcceptedPayout = translateAsset(operationValue.max_accepted_payout);
            }
            sscTransactions = [
              {
                contractName: 'comments',
                contractAction: 'commentOptions',
                contractPayload: {
                  author: operationValue.author,
                  maxAcceptedPayout,
                  allowVotes: operationValue.allow_votes,
                  allowCurationRewards: operationValue.allow_curation_rewards,
                  beneficiaries,
                },
              },
            ];
          } else if (operationType === 'vote') {
            id = `ssc-${chainIdentifier}`;
            sender = 'null';
            permlink = operationValue.permlink; // eslint-disable-line prefer-destructuring

            sscTransactions = [
              {
                contractName: 'comments',
                contractAction: 'vote',
                contractPayload: {
                  voter: operationValue.voter,
                  author: operationValue.author,
                  weight: operationValue.weight,
                },
              },
            ];
          }

          if (id && id === `ssc-${chainIdentifier}` && sscTransactions.length > 0) {
            const nbTransactions = sscTransactions.length;
            for (let index = 0; index < nbTransactions; index += 1) {
              const sscTransaction = sscTransactions[index];

              const { contractName, contractAction, contractPayload } = sscTransaction;
              if (contractName && typeof contractName === 'string'
                && contractAction && typeof contractAction === 'string'
                && contractPayload && typeof contractPayload === 'object') {
                contractPayload.recipient = recipient;
                contractPayload.amountHIVEHBD = amount;
                contractPayload.isSignedWithActiveKey = isSignedWithActiveKey;
                contractPayload.permlink = permlink;

                if (recipient === null) {
                  delete contractPayload.recipient;
                }

                if (amount === null) {
                  delete contractPayload.amountHIVEHBD;
                }

                if (isSignedWithActiveKey === null) {
                  delete contractPayload.isSignedWithActiveKey;
                }

                if (permlink === null) {
                  delete contractPayload.permlink;
                }

                // callingContractInfo is a reserved property
                // it is used to provide information about a contract when calling
                // a contract action from another contract
                if (contractPayload.callingContractInfo) {
                  delete contractPayload.callingContractInfo;
                }

                // set the sender to null when calling the comment action
                // this way we allow people to create comments only via the comment operation
                let txSender = sender;
                if (operationType === 'comment' && contractName === 'comments' && contractAction === 'comment') {
                  contractPayload.author = sender;
                  txSender = 'null';
                }

                // if multi transactions
                // append the index of the transaction to the Hive transaction id
                let SSCtransactionId = block.transaction_ids[i];

                if (nbOperations > 1) {
                  SSCtransactionId = `${SSCtransactionId}-${indexOp}`;
                }

                if (nbTransactions > 1) {
                  SSCtransactionId = `${SSCtransactionId}-${index}`;
                }

                log.info(
                  'sender:',
                  txSender,
                  'recipient',
                  recipient,
                  'amount',
                  amount,
                  'contractName:',
                  contractName,
                  'contractAction:',
                  contractAction,
                  'contractPayload:',
                  contractPayload,
                );
                newTransactions.push(new Transaction(
                    refBlockNumber,
                    SSCtransactionId,
                    txSender,
                    contractName,
                    contractAction,
                    JSON.stringify(contractPayload),
                  )
                );
              }
            }
          }
        } catch (e) {
          log.info('Invalid transaction', e);
        }
      }
    }
  }

  return newTransactions;
};

const sendBlock = block => ipc.send(
  { to: BC_PLUGIN_NAME, action: BC_PLUGIN_ACTIONS.PRODUCE_NEW_BLOCK_SYNC, payload: block },
);

const getLatestBlockMetadata = () => database.getLatestBlockMetadata();

// process Hive block
const processBlock = async (block) => {
  if (stopStream) return;

  await sendBlock(
    {
      // we timestamp the block with the Hive block timestamp
      timestamp: block.timestamp,
      refHiveBlockNumber: block.blockNumber,
      refHiveBlockId: block.block_id,
      prevRefHiveBlockId: block.previous,
      transactions: parseTransactions(
        block.blockNumber,
        block,
      ),
    },
  );

  lastBlockSentToBlockchain = block.blockNumber;
};

const updateGlobalProps = async () => {
  try {
    if (client !== null) {
      const globProps = await client.database.getDynamicGlobalProperties();
      hiveHeadBlockNumber = globProps.head_block_number;
      const delta = hiveHeadBlockNumber - currentHiveBlock;
      // eslint-disable-next-line no-console
      console.log(`head_block_number ${hiveHeadBlockNumber}`, `currentBlock ${currentHiveBlock}`, `Hive blockchain is ${delta > 0 ? delta : 0} blocks ahead`);
      const nodes = Object.keys(totalRequests);
      nodes.forEach((node) => {
        // eslint-disable-next-line no-console
        console.log(formatNodeFetchAverage(node, totalTime[node], totalRequests[node]));
      });
    }
  } catch (ex) {
    console.error('An error occured while trying to fetch the Hive blockchain global properties'); // eslint-disable-line no-console
  }
  updaterGlobalPropsHandler = setTimeout(() => updateGlobalProps(), 10000);
};

const addBlockToBuffer = async (block) => {
  const finalBlock = block;
  finalBlock.blockNumber = currentHiveBlock;

  // if the buffer is full
  if (buffer.size() + 1 > antiForkBufferMaxSize) {
    const lastBlock = buffer.last();

    // we can send the oldest block of the buffer to the blockchain plugin
    if (lastBlock) {
      await processBlock(lastBlock);
    }
  }
  buffer.push(finalBlock);
};

const doClientGetBlock = async (client, blockNumber) => {
  let res = null;
  if (useBlockApi) {
    res = await client.call('block_api', 'get_block', { "block_num": blockNumber});
    res = res.block;
    if (res) {
      res.blockNumber = blockNumber;
    }
  } else {
    res = await client.database.getBlock(blockNumber);
  }
  return res;
}

const getOrderedStreamNodes = (streamNodes, preferredNode) => {
  const preferredIndex = streamNodes.indexOf(preferredNode);

  if (preferredIndex === -1) {
    return [...streamNodes];
  }

  return [
    ...streamNodes.slice(preferredIndex),
    ...streamNodes.slice(0, preferredIndex),
  ];
};

const isNodeCoolingDown = node => nodeCooldownUntil[node] && nodeCooldownUntil[node] > Date.now();

const markNodeSuccess = (node) => {
  nodeFailureCount[node] = 0;
  if (nodeCooldownUntil[node] && nodeCooldownUntil[node] <= Date.now()) {
    delete nodeCooldownUntil[node];
  }
};

const markNodeFailure = (node, reason) => {
  nodeFailureCount[node] = (nodeFailureCount[node] || 0) + 1;
  nodeLastFailureAt[node] = Date.now();

  if (nodeFailureCount[node] >= nodeFailureThreshold) {
    nodeCooldownUntil[node] = Date.now() + nodeCooldownMs;
    nodeFailureCount[node] = 0;
    log.warn(`Cooling down node ${node} for ${nodeCooldownMs} ms after repeated failures (${reason})`);
  }
};

const updateQps = (nodes) => {
  let nextQps = maxQps;
  if (adaptiveQps) {
    const failureWindowStart = Date.now() - 5 * 60 * 1000;
    const failingNodes = nodes.filter((node) => nodeLastFailureAt[node]
      && nodeLastFailureAt[node] >= failureWindowStart).length;

    if (failingNodes === 0) {
      nextQps = Math.min(maxQps * 2, adaptiveQpsMax);
    } else if (failingNodes > 1) {
      nextQps = Math.max(1, Math.floor(maxQps / 2));
    }
  }

  if (nextQps !== currentQps) {
    currentQps = nextQps;
    log.warn(`Streamer QPS changed to ${currentQps}`);
  }
  capacity = currentQps * nodes.length;
};

const updateLookaheadBufferSize = () => {
  if (!dynamicLookaheadBuffer || hiveHeadBlockNumber === 0) return;

  const syncLag = Math.max(0, hiveHeadBlockNumber - currentHiveBlock);
  let nextSize = lookaheadBufferSize;
  if (syncLag <= 100) {
    nextSize = Math.min(5, dynamicLookaheadBufferMaxSize);
  } else if (syncLag <= 10000) {
    nextSize = Math.min(20, dynamicLookaheadBufferMaxSize);
  } else {
    nextSize = dynamicLookaheadBufferMaxSize;
  }

  if (nextSize === lookaheadBufferSize) return;

  const previousSize = lookaheadBufferSize;
  const previousBuffer = blockLookaheadBuffer;
  const nextBuffer = Array(nextSize);
  const retainedEntries = Math.min(previousSize, nextSize);
  for (let i = 0; i < retainedEntries; i += 1) {
    const previousIndex = (lookaheadStartIndex + i) % previousSize;
    nextBuffer[i] = previousBuffer[previousIndex];
  }
  blockLookaheadBuffer = nextBuffer;
  lookaheadBufferSize = nextSize;
  lookaheadStartIndex = 0;
  log.info(`Streamer lookahead buffer changed to ${nextSize} (sync lag ${syncLag})`);
};

const promoteNode = (node) => {
  if (!streamNodeOrder.includes(node)) {
    return;
  }

  streamNodeOrder = [node, ...streamNodeOrder.filter(n => n !== node)];

  if (clients && clients[node]) {
    client = clients[node];
  }
};

const throttledGetBlockFromNode = async (blockNumber, node) => {
  if (inFlightRequests[node] < currentQps) {
    totalInFlightRequests += 1;
    inFlightRequests[node] += 1;
    let res = null;
    const timeStart = Date.now();
    try {
      const hiveClient = clients[node];
      res = await doClientGetBlock(hiveClient, blockNumber);
      const activeNode = hiveClient.currentAddress || node;
      markNodeSuccess(activeNode);
      if (activeNode !== node) {
        markNodeFailure(node, `request failed over to ${activeNode}`);
        promoteNode(activeNode);
      }
      totalRequests[activeNode] += 1;
      totalTime[activeNode] += Date.now() - timeStart;
    } catch (err) {
      log.error(`Error fetching block ${blockNumber} on node ${node}, took ${Date.now() - timeStart} ms`);
      log.error(err);
      markNodeFailure(node, err.code || err.message);
    }

    inFlightRequests[node] -= 1;
    totalInFlightRequests -= 1;
    if (pendingRequests.length > 0) {
      pendingRequests.shift()();
    }
    return res;
  }
  return null;
};

const throttledGetBlock = async (blockNumber) => {
  const nodes = streamNodeOrder.length > 0 ? streamNodeOrder : Object.keys(clients);
  nodes.forEach((n) => {
    if (inFlightRequests[n] === undefined) {
      inFlightRequests[n] = 0;
      totalRequests[n] = 0;
      totalTime[n] = 0;
      nodeFailureCount[n] = 0;
    }
  });
  updateQps(nodes);
  const activeNodes = nodes.filter(n => !isNodeCoolingDown(n));
  const eligibleNodes = activeNodes.length > 0 ? activeNodes : nodes;
  if (totalInFlightRequests < capacity) {
    // select node in order
    for (let i = 0; i < eligibleNodes.length; i += 1) {
      const node = eligibleNodes[i];
      if (inFlightRequests[node] < currentQps) {
        return throttledGetBlockFromNode(blockNumber, node);
      }
    }
  }
  await new Promise(resolve => pendingRequests.push(resolve));
  return throttledGetBlock(blockNumber);
};


const getBlock = async (blockNumber) => {
  updateLookaheadBufferSize();
  // schedule lookahead block fetch
  let scanIndex = lookaheadStartIndex;
  for (let i = 0; i < lookaheadBufferSize; i += 1) {
    if (!blockLookaheadBuffer[scanIndex]) {
      blockLookaheadBuffer[scanIndex] = throttledGetBlock(lookaheadStartBlock + i);
    }
    scanIndex += 1;
    if (scanIndex >= lookaheadBufferSize) scanIndex -= lookaheadBufferSize;
  }
  let lookupIndex = blockNumber - lookaheadStartBlock + lookaheadStartIndex;
  if (lookupIndex >= lookaheadBufferSize) lookupIndex -= lookaheadBufferSize;
  if (lookupIndex >= 0 && lookupIndex < lookaheadBufferSize) {
    const block = await blockLookaheadBuffer[lookupIndex];
    if (block) {
      return block;
    }
    // retry
    blockLookaheadBuffer[lookupIndex] = null;
    return null;
  }
  return doClientGetBlock(client, blockNumber);
};

const streamBlocks = async (reject) => {
  if (stopStream) return;
  try {
    const block = await getBlock(currentHiveBlock);
    let addBlockToBuf = false;

    if (block) {
      // check if there are data in the buffer
      if (buffer.size() > 0) {
        const lastBlock = buffer.first();
        if (lastBlock.block_id === block.previous) {
          addBlockToBuf = true;
        } else {
          buffer.clear();
          const msg = `a fork happened between block ${currentHiveBlock - 1} and block ${currentHiveBlock}`;
          currentHiveBlock = lastBlockSentToBlockchain + 1;
          throw new ForkException(msg);
        }
      } else {
        // get the previous block
        const prevBlock = await getBlock(currentHiveBlock - 1);

        if (prevBlock && prevBlock.block_id === block.previous) {
          addBlockToBuf = true;
        } else {
          throw new ForkException(`a fork happened between block ${currentHiveBlock - 1} and block ${currentHiveBlock}`);
        }
      }

      // add the block to the buffer
      if (addBlockToBuf === true) {
        await addBlockToBuffer(block);
      }
      currentHiveBlock += 1;
      blockLookaheadBuffer[lookaheadStartIndex] = null;
      lookaheadStartIndex += 1;
      if (lookaheadStartIndex >= lookaheadBufferSize) lookaheadStartIndex -= lookaheadBufferSize;
      lookaheadStartBlock += 1;
      streamBlocks(reject);
    } else {
      blockStreamerHandler = setTimeout(() => {
        streamBlocks(reject);
      }, 500);
    }
  } catch (err) {
    reject(err);
  }
};

const initHiveClient = (streamNodes, node) => {
  streamNodeOrder = [...streamNodes];

  if (!clients) {
    clients = {};
  }

  streamNodes.forEach((n) => {
    if (!clients[n]) {
      // Keep the existing scheduler, but let each request fail over across
      // the full configured node list instead of hanging on a single RPC.
      clients[n] = new dhive.Client(getOrderedStreamNodes(streamNodes, n));
    }
  });

  if (!clients[node]) {
    clients[node] = new dhive.Client(getOrderedStreamNodes(streamNodes, node));
  }
  client = clients[node];
};

const startStreaming = (conf) => {
  const {
    streamNodes,
    chainId,
    startHiveBlock,
  } = conf;
  currentHiveBlock = startHiveBlock;
  lookaheadStartIndex = 0;
  lookaheadStartBlock = currentHiveBlock;
  blockLookaheadBuffer = Array(lookaheadBufferSize);
  chainIdentifier = chainId;
  const node = streamNodes[0];
  initHiveClient(streamNodes, node);

  return new Promise((resolve, reject) => { // eslint-disable-line no-unused-vars
    console.log('Starting Hive streaming at ', node); // eslint-disable-line no-console
    streamBlocks(reject);
  }).catch((err) => {
    console.error('Stream error:', err.message, 'with', node); // eslint-disable-line no-console
    streamNodes.push(streamNodes.shift());
    startStreaming(Object.assign({}, conf, { startHiveBlock: getCurrentBlock() }));
  });
};

function getRefBlockNumber(block) {
  if (block.otherHashChangeRefHiveBlocks) {
    return block.otherHashChangeRefHiveBlocks[block.otherHashChangeRefHiveBlocks.length - 1];
  }
  return block.refHiveBlockNumber;
}

// stream the Hive blockchain to find transactions related to the sidechain
const init = async (conf) => {
  const {
    databaseURL,
    databaseName,
    streamerConfig,
  } = conf;
  if (streamerConfig) {
    antiForkBufferMaxSize = streamerConfig.antiForkBufferMaxSize; // eslint-disable-line prefer-destructuring
    maxQps = streamerConfig.maxQps; // eslint-disable-line prefer-destructuring
    lookaheadBufferSize = streamerConfig.lookaheadBufferSize; // eslint-disable-line prefer-destructuring
    useBlockApi = streamerConfig.useBlockApi; // eslint-disable-line prefer-destructuring
    nodeFailureThreshold = streamerConfig.nodeFailureThreshold || nodeFailureThreshold; // eslint-disable-line prefer-destructuring
    nodeCooldownMs = streamerConfig.nodeCooldownMs || nodeCooldownMs; // eslint-disable-line prefer-destructuring
    adaptiveQps = streamerConfig.adaptiveQps || adaptiveQps; // eslint-disable-line prefer-destructuring
    adaptiveQpsMax = streamerConfig.adaptiveQpsMax || maxQps * 2; // eslint-disable-line prefer-destructuring
    dynamicLookaheadBuffer = streamerConfig.dynamicLookaheadBuffer || dynamicLookaheadBuffer; // eslint-disable-line prefer-destructuring
    dynamicLookaheadBufferMaxSize = streamerConfig.dynamicLookaheadBufferMaxSize || dynamicLookaheadBufferMaxSize; // eslint-disable-line prefer-destructuring
  }
  currentQps = maxQps;
  adaptiveQpsMax = Math.max(maxQps, adaptiveQpsMax);
  dynamicLookaheadBufferMaxSize = Math.max(lookaheadBufferSize, dynamicLookaheadBufferMaxSize);
  buffer = new Queue(antiForkBufferMaxSize);
  blockLookaheadBuffer = Array(lookaheadBufferSize);
  const finalConf = conf;

  database = new Database();
  await database.init(databaseURL, databaseName);
  // get latest block metadata to ensure that startHiveBlock saved in the config.json is not lower
  const block = await getLatestBlockMetadata();
  if (block) {
    const refBlockNumber = getRefBlockNumber(block);
    if (finalConf.startHiveBlock < refBlockNumber) {
      console.log(`adjusted startHiveBlock automatically to block ${refBlockNumber + 1} as it was lower than the refHiveBlockNumber available`); // eslint-disable-line no-console
      finalConf.startHiveBlock = refBlockNumber + 1;
    }
  }

  startStreaming(conf);
  updateGlobalProps();
};

ipc.onReceiveMessage((message) => {
  const {
    action,
    payload,
    // from,
  } = message;

  switch (action) {
    case 'init':
      init(payload);
      ipc.reply(message);
      console.log('successfully initialized'); // eslint-disable-line no-console
      break;
    case 'stop':
      ipc.reply(message, stop());
      console.log('successfully stopped'); // eslint-disable-line no-console
      break;
    case PLUGIN_ACTIONS.GET_CURRENT_BLOCK:
      ipc.reply(message, getCurrentBlock());
      break;
    case PLUGIN_ACTIONS.GET_SYNC_LAG:
      ipc.reply(message, getSyncLag());
      break;
    default:
      ipc.reply(message);
      break;
  }
});

module.exports.PLUGIN_NAME = PLUGIN_NAME;
module.exports.PLUGIN_PATH = PLUGIN_PATH;
module.exports.PLUGIN_ACTIONS = PLUGIN_ACTIONS;
