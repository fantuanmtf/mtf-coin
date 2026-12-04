# MtF Coin

一个最小的 Solana SPL Token 部署工具，用来创建 **MtF Coin (MTF)**：标准 SPL mint + Metaplex 元数据 + 初始供应量。

这不是稳定币，也没有储备、锚定、流动性、做市、募资、法币通道或宣传页面。它只是一个 meme token 的技术交付物，代币本身没有内在价值。

## 这个仓库做什么

`src/create-token.js` 会按顺序完成：

1. 创建一个新的 SPL Token mint（默认 6 位小数）。
2. 为接收钱包创建 Associated Token Account (ATA)。
3. 把初始供应量 mint 到接收钱包。
4. 通过 Metaplex Token Metadata 写入名称、符号和 metadata URI。
5. 把 mint authority / freeze authority 转给接收钱包，或按配置撤销。
6. 把公开地址和交易签名写入 `deployment.json`，方便交付和核对。

默认参数：

| 项目 | 默认值 |
|---|---|
| 名称 | `MtF Coin` |
| 符号 | `MTF` |
| 小数位 | `6` |
| 总供应量 | `1,000,000,000` |
| 网络 | `devnet` |
| mint authority | 转给接收钱包 |
| freeze authority | 撤销 |
| metadata | 可更新，更新权归接收钱包 |

## 不包含什么

- 不创建流动性池，不做市，不定价。
- 不处理法币入金、出金、KYC、托管。
- 不做募资、空投、宣传、社区运营。
- 不提供隐私功能；标准 SPL Token 的转账在链上是公开的。
- 不保证任何钱包、DEX 或行情网站会自动展示这个 token。

这些都不在本次代码交付范围内。

## 前置条件

- Node.js >= 20（当前环境是 v22）。
- 一个**专用的** Solana 钱包 keypair JSON 文件。不要用你的主钱包。
- 钱包里至少有约 `0.02 SOL`（devnet 可以用水龙头）。
- 接收方的 Solana 钱包地址（base58）。
- 一个公开可访问的 metadata JSON URL（见下文）。

## 安装

```bash
cd /home/haiyan/git/mtf-coin
npm install
cp .env.example .env
```

## 生成一个专用钱包

如果还没有 keypair，可以生成一个：

```bash
npm run keygen -- ./keypair.json
```

它会打印公钥，并把私钥写入 `./keypair.json`（权限 600）。把公钥发给朋友或从交易所提少量 SOL 进去。**不要把这个文件提交到 git，也不要发给人。**

如果你已经有 Solana CLI keypair，把 `.env` 里的 `KEYPAIR_PATH` 指向它即可，例如：

```env
KEYPAIR_PATH=/home/haiyan/.config/solana/id.json
```

## 配置 `.env`

```bash
cp .env.example .env
```

关键变量：

| 变量 | 说明 |
|---|---|
| `CLUSTER` | `devnet` 或 `mainnet-beta` |
| `RPC_URL` | 可选，自定义 RPC；公共 RPC 可能限流 |
| `KEYPAIR_PATH` | 付款钱包的 keypair JSON 路径 |
| `RECIPIENT_WALLET` | 接收初始供应量的钱包地址；真实运行必填 |
| `TOKEN_NAME` | 代币名称，最多 32 字符 |
| `TOKEN_SYMBOL` | 代币符号，最多 10 字符 |
| `TOKEN_DECIMALS` | 0-9，默认 6 |
| `TOKEN_SUPPLY` | 初始供应量，默认 1000000000 |
| `METADATA_URI` | 上传后的 metadata JSON 公网 URL，最多 200 字符 |
| `REVOKE_MINT_AUTHORITY` | `true` 撤销增发权；`false` 转给接收方 |
| `REVOKE_FREEZE_AUTHORITY` | `true` 撤销冻结权；`false` 转给接收方 |
| `IMMUTABLE_METADATA` | `true` 后 metadata 永久不可更新 |
| `I_MEAN_MAINNET` | 主网安全开关，只有确认时才设为 `yes` |

## 准备 logo 和 metadata

Metaplex 的链上 metadata 只存一个 URI，真正的名称、图标、描述放在这个 URI 指向的 JSON 里。

1. 替换 `assets/logo.svg` 为最终 logo（或直接用现在的占位图）。
2. 把 logo 上传到一个公开 HTTPS 地址（Arweave、IPFS、GitHub raw、你自己的域名都可以）。
3. 编辑 `metadata/token.json`：
   - `name`、`symbol` 要和 `.env` 里的 `TOKEN_NAME`、`TOKEN_SYMBOL` 一致。
   - `image` 和 `properties.files[0].uri` 改成 logo 的公网 URL。
   - `description` 写清楚这是 meme token、没有内在价值。
4. 把 `metadata/token.json` 上传到公开 HTTPS 地址。
5. 把 `.env` 里的 `METADATA_URI` 设为这个 JSON 的 URL。

> 本地文件路径、`file://`、内网地址都不行；钱包和浏览器需要能从公网读取。

## 试运行（不发交易）

```bash
npm run dry-run
```

它会加载配置、打印付款地址、接收地址、代币参数和权限计划，但不会发送任何交易。没有 keypair 时会生成一个随机临时地址用于展示，不会写文件。

## 本地私链冒烟测试（不花真钱）

如果 devnet 水龙头不可用，或你想先看完整交易，可以在一台本地 `solana-test-validator` 上跑一遍。它会真实创建 mint、ATA、mint 供应量、Metaplex metadata，并真实发送交易，只是链是本地临时的。

```bash
npm run get:solana     # 下载预编译 solana-test-validator 到 .local/
npm run fetch:mpl      # 从主网 RPC 取 Metaplex Token Metadata 程序，存到 .local/
npm run smoke:local    # 启动本地链 + 发币 + 验证，日志写到 logs/
```

`smoke:local` 会：

- 在 `127.0.0.1:8899` 启动本地 validator，ledger 在 `.local/test-ledger`。
- 生成 `.local/smoke-payer.json` 和 `.local/smoke-recipient.json`（仅测试用）。
- 用本地水龙头给 payer 2 SOL。
- 部署 `MtF Coin Smoke (MTFS)`，1,000,000 枚，6 位小数。
- 验证 mint、接收方余额、metadata PDA 和每笔交易。
- 生成：
  - `logs/smoke-local-<时间>.log`：完整输出
  - `logs/validator-<时间>.log`：validator 日志
  - `logs/smoke-<时间>-deployment.json`：本次的公开地址和签名

日志里只有公开地址、签名和程序日志，没有私钥。

> 本地测试用的 metadata URI 是 `https://example.com/mtf-smoke.json`，只用于让 Metaplex 指令通过；真实发布前要换成你自己的公网 JSON。

### 没有 validator 时的 bankrun 冒烟

如果预编译 validator 下载不下来，或者只想先快速验证完整发币流程，可以用 `solana-bankrun`。它把 Solana 1.18 runtime 直接跑在 Node 进程里，不需要 RPC、水龙头或独立链进程；SPL Token、Associated Token Account 和 Metaplex 程序都在同一个进程里执行。

```bash
npm run fetch:mpl       # 只需要执行一次，下载 Metaplex 程序
npm run smoke:bankrun   # 本地进程内发币 + 验证，日志写到 logs/
```

它会创建真实的 mint、ATA、初始供应量和 Metaplex metadata，并验证 mint/ATA/metadata、权限转移和撤销，以及 6 笔交易的状态。日志：

- `logs/smoke-bankrun-<时间>.log`：完整输出
- `logs/smoke-bankrun-latest.log`：最近一次
- `logs/smoke-bankrun-<时间>.json`：公开地址和签名摘要

bankrun 是进程内测试 runtime，不是常驻的私有链，也没有 HTTP RPC；它的 ledger 在进程结束时消失。要长期保留本地链状态，还是需要 `solana-test-validator`。

### 想自己编译 Solana

预编译包已经够用；如果你坚持从源码构建（耗 10GB+ 磁盘、较长时间、8GB 内存更稳妥）：

```bash
git clone --depth 1 --branch v1.18.26 https://gitee.com/mirrors/solana.git .local/solana-src
cd .local/solana-src
cargo build --release --bin solana-test-validator
```

然后把 `SOLANA_TEST_VALIDATOR` 指向 `target/release/solana-test-validator` 再跑 `npm run smoke:local`。这一步没有在本次环境里编译验证；优先用 `npm run get:solana`。

## Devnet 部署

确保接收地址已经填好，然后：

```bash
npm run create:devnet -- --airdrop
```

`--airdrop` 只在 devnet 生效：余额低于 0.02 SOL 时向水龙头申请 2 SOL。如果钱包已经有 devnet SOL，可以不加。

如果 `api.devnet.solana.com` 在你的网络不可达（`fetch failed` / timeout），在 `.env` 里换一个可用的 devnet RPC，例如：

```env
RPC_URL=https://devnet.rpcpool.com
```

如果该 RPC 的水龙头也关闭，去 https://faucet.solana.com 领 devnet SOL，然后不加 `--airdrop` 直接运行。

成功后会在项目根目录生成 `deployment.json`，里面有：

- `mint`：代币 mint 地址
- `tokenAccount`：接收方的 ATA
- `metadata`：Metaplex metadata PDA
- `signatures`：每一步的交易签名

在 Solana Explorer 查看：

```text
https://explorer.solana.com/address/<MINT>?cluster=devnet
```

## 主网部署

主网会花真 SOL。建议先用 devnet 完整跑一遍，确认名称、符号、logo、接收地址都没问题。

1. 把 `.env` 里的 `CLUSTER` 改成 `mainnet-beta`。
2. 给付款钱包充值至少约 `0.02 SOL`。
3. 确认 `RECIPIENT_WALLET` 是朋友控制的钱包。
4. 把 `I_MEAN_MAINNET` 改成 `yes`。
5. 运行：

```bash
npm run create:mainnet
```

脚本还会要求 `--confirm`（`create:mainnet` 已经包含），并且在检测到 mainnet RPC 时检查 `I_MEAN_MAINNET=yes`。两个条件缺一不可。

主网 Explorer：

```text
https://explorer.solana.com/address/<MINT>
```

## 交付和权限

部署完成后，把 `deployment.json` 和 mint 地址发给朋友。默认情况下：

- 初始供应量已经在朋友的 ATA 里。
- mint authority 已经转给朋友（除非 `REVOKE_MINT_AUTHORITY=true`）。
- freeze authority 已经撤销（除非 `REVOKE_FREEZE_AUTHORITY=true`）。
- metadata update authority 是朋友的钱包（除非 `IMMUTABLE_METADATA=true`）。

付款钱包在交付后不再需要参与日常维护。朋友可以用 Phantom / Backpack / Solflare 导入 mint 地址查看和转账。

如果朋友想要“固定总量、永不增发”的承诺，把 `REVOKE_MINT_AUTHORITY=true`；如果以后还可能增发，就保持 `false`，由朋友自己控制。

## 安全注意事项

- `.env`、`keypair.json`、`deployment.json`、`.local/` 已加入 `.gitignore`，不要提交。
- 用专用钱包，不要用存有大额资产的主钱包。
- `deployment.json` 只有公开地址和签名，没有私钥；但仍建议只私下发给朋友。
- 创建 mint 时使用的临时 mint keypair 不会保存；mint 地址会立即写入 `deployment.json`。如果脚本在中间失败，先看这个文件里的地址，不要重复创建。
- 主网运行前，先确认接收地址无误。链上转账不可撤销。
- 公共 RPC 可能限流；如果遇到 429，把 `RPC_URL` 换成自己的 RPC。

## 常见问题

**`Keypair not found`**

运行 `npm run keygen -- ./keypair.json`，或把 `KEYPAIR_PATH` 指向已有 keypair。

**`Payer needs at least 0.02 SOL`**

给付款地址转 SOL；devnet 可以加 `--airdrop`。

**`fetch failed` / `Connection timed out`**

当前 RPC 不可达。换一个可用的 `RPC_URL`（见上面 Devnet 部署的说明），或检查网络/代理。

**`METADATA_URI is required for a real run`**

先把 `metadata/token.json` 上传到公网，再把 URL 填进 `.env`。

**`Refusing mainnet run`**

把 `.env` 里的 `I_MEAN_MAINNET` 改成 `yes`，并确认你真的要花主网 SOL。

**`METADATA_URI must be at most 200 characters`**

换一个短一点的 URL，或用短域名/短路径。

**钱包里看不到 token**

用 mint 地址手动添加 token；有些钱包需要几分钟缓存 metadata。

## 目录结构

```text
mtf-coin/
├── src/
│   ├── config.js        # 参数、环境变量、安全检查
│   ├── create-token.js  # 部署主脚本
│   └── keygen.js        # 生成专用 keypair
├── assets/
│   └── logo.svg         # 占位 logo，可替换
├── metadata/
│   └── token.json       # 上传到公网的 metadata 模板
├── scripts/
│   ├── get-solana-release.sh # 下载预编译 solana-test-validator
│   ├── fetch-mpl-program.js  # 从主网取 Metaplex 程序
│   ├── smoke-local.sh        # 本地 validator 冒烟测试
│   ├── smoke-bankrun.js      # 无 validator 的进程内冒烟测试
│   └── verify-local.js       # 链上核对 mint/ATA/metadata/交易
├── logs/                # 冒烟测试日志（运行后生成）
├── .env.example
├── package.json
└── README.md
```
