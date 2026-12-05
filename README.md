# 🍥 MtF Coin (MTF)

[![CI](https://github.com/fantuanmtf/mtf-coin/actions/workflows/ci.yml/badge.svg)](https://github.com/fantuanmtf/mtf-coin/actions/workflows/ci.yml)

MtF Coin 是一个面向跨性别社区、用于 meme 打赏和可见性的 Solana SPL Token。这个仓库是它的**安全优先部署工具包**：把 token 身份、元数据、部署状态、网络校验和独立验证做成可测试、可恢复、可审计的流程。

<p align="center">
  <img src="assets/logo-512.png" alt="MtF Coin logo" width="220">
</p>

> **这不是投资产品。** MTF 是 meme token，没有内在价值、没有资产背书、没有收益承诺，也不是证券。仓库不包含募资、流动性、做市、法币出入金或价格维护逻辑。
>
> Logo 是原创的鱼板（narutomaki）内旋图案，使用跨性别旗配色。它参考了补佳乐（Progynova）包装上的粉色内旋视觉语言，但**不是** Bayer/Progynova 的商标、包装或官方素材，也不含任何医疗声明或隶属关系。🍥 是本项目的品牌简写。

---

## 目录

- [它做什么](#它做什么)
- [安全默认值](#安全默认值)
- [快速开始](#快速开始)
- [配置](#配置)
- [Token 身份与元数据](#token-身份与元数据)
- [部署流程](#部署流程)
- [部署状态与恢复](#部署状态与恢复)
- [独立验证](#独立验证)
- [后续增发（mint-more）](#后续增发mint-more)
- [Squads 多签增发（squads-mint）](#squads-多签增发squads-mint)
- [本地测试](#本地测试)
- [主网前检查](#主网前检查)
- [安全模型](#安全模型)
- [目录结构](#目录结构)
- [常见问题](#常见问题)
- [License 与免责声明](#license-与免责声明)

---

## 它做什么

一次部署会按顺序完成：

1. 创建 SPL Token mint（默认 6 位小数）。
2. 为 recipient 创建关联 token account（ATA）。
3. 铸造全部初始供应量到该 ATA。
4. 创建 Metaplex Token Metadata（名称、符号、图片、描述、URI）。
5. 按配置撤销或转移 mint authority / freeze authority。
6. 从链上重新读取 mint、ATA、metadata，逐项对照预期值。

关键点：

- **Token 身份只有一个来源**：`token.config.json`。名称、符号、小数位、供应量、描述、图片和 metadata URI 都在这里。
- **每次部署都有独立状态文件**：`deployments/<cluster>-<timestamp>-<random>.json`，创建后不会覆盖。
- **部署前校验网络**：读取 RPC 的 genesis hash，确认它真的是 devnet / testnet / mainnet / local。
- **metadata 预检**：真实部署前会抓取公开 HTTPS metadata JSON，检查 name/symbol/image 是否与本地一致。
- **失败可恢复**：每一步写入状态；用 `--resume` 继续，不会重新创建一个 mint。
- **独立验证**：`npm run verify -- <state-file>` 不需要私钥，只读链上数据并核对所有记录的交易。

## 安全默认值

| 项目 | 默认值 | 原因 |
|---|---|---|
| `token.config.json` → `decimals` | `6` | Solana 常见精度，适合打赏。 |
| `token.config.json` → `supply` | `1000000000` | 固定 10 亿枚，是唯一供应量来源。 |
| `REVOKE_MINT_AUTHORITY` | `true` | 部署后不再增发，供应量固定。 |
| `REVOKE_FREEZE_AUTHORITY` | `true` | 任何人不能冻结持有者的 token account。 |
| `IMMUTABLE_METADATA` | `false` | 默认允许修正元数据；确认无误后可设 `true`。 |
| metadata update authority | recipient（默认；`UPDATE_AUTHORITY` 可覆盖） | 交付后由该地址管理。 |
| 部署状态文件 | `0600` | 只含公开地址和签名，仍按最小权限保存。 |
| 状态目录 | `0700` | 防止同机其他用户读取部署记录。 |
| 自定义 RPC URL | 不写入状态 | 防止 Helius/QuickNode 等 API key 泄漏。 |

如果你希望保留增发能力，可以显式设置 `REVOKE_MINT_AUTHORITY=false`。这会让 recipient 继续持有 mint authority；对社区 token 来说，这通常是一个需要公开解释的信任成本。

## 快速开始

### 环境

- Node.js **20+**（推荐 22，见 `.nvmrc`）
- npm 10+
- 一个 Solana 钱包 keypair（用于付 gas 和初始 mint authority）

```bash
git clone git@github.com:fantuanmtf/mtf-coin.git
cd mtf-coin
npm ci
cp .env.example .env
```

编辑 `.env`，至少设置：

```dotenv
CLUSTER=devnet
KEYPAIR_PATH=~/.config/solana/id.json
RECIPIENT_WALLET=<接收初始供应量、默认也是 metadata update authority 的地址>
```

> `RECIPIENT_WALLET` 在真实部署时是必填的。dry-run 可以省略，此时 recipient 默认等于 payer，但会产生 warning。

如果没有 keypair：

```bash
npm run keygen -- ./keypair.json
chmod 600 ./keypair.json
```

然后把 `KEYPAIR_PATH=./keypair.json` 写进 `.env`。**不要把 keypair 提交到 git，也不要在聊天/截图里发送。**

### 先做一次 dry-run

```bash
npm run dry-run
```

dry-run 会：

- 读取 `token.config.json` 和 `metadata/token.json`；
- 校验两者一致；
- 打印集群、RPC、payer、recipient、供应量、权限计划；
- 如果 metadata 公网 URL 还不可访问，会给出 warning（本地文件仍然会校验）；
- **不发送任何交易**。

### 构建/检查元数据

```bash
npm run metadata:check
```

如果失败：

```bash
npm run metadata:build
```

然后提交 `metadata/token.json` 的变化。

真实部署前，建议再跑一次公网预检：

```bash
npm run metadata:preflight
```

它会抓取 `metadataUri` 指向的公开 JSON，校验 name/symbol/image，并把远端文档的规范化 SHA-256 与本地 `metadata/token.json` 对比。这个命令依赖 GitHub Pages 已经完成构建，所以不放进 CI；主网前应手动跑一次。

### 部署到 devnet

```bash
npm run create:devnet
```

成功后输出会包含：

- 状态文件路径；
- mint 地址；
- token account；
- metadata account；
- metadata SHA-256；
- 每笔交易签名；
- Solana Explorer 链接；
- 下一步验证命令。

验证：

```bash
npm run verify -- deployments/devnet-20261204-120000-abc123.json
```

### 部署到主网

**不要直接运行。** 先完成 [docs/MAINNET_CHECKLIST.md](docs/MAINNET_CHECKLIST.md)。

```bash
# .env 中：
# CLUSTER=mainnet-beta
# I_MEAN_MAINNET=yes
# RPC_URL=<你信任的主网 RPC>
# RECIPIENT_WALLET=<已核对地址>

npm run create:mainnet
```

主网有多层防护：`CLUSTER=mainnet-beta`、RPC genesis hash 必须等于主网 genesis、`I_MEAN_MAINNET=yes`。三者缺一不可。自定义 RPC 即使 URL 里没有 “mainnet” 字样，也会被 genesis hash 识别。

## 配置

### `token.config.json`：唯一的 token 身份

```json
{
  "name": "MtF Coin",
  "symbol": "MTF",
  "decimals": 6,
  "supply": "1000000000",
  "description": "MtF Coin is a trans community meme token on Solana, made for tipping and visibility. No intrinsic value, no backing, no promises, and not a security. Fixed supply; mint and freeze authorities are revoked by default.",
  "image": "https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png",
  "externalUrl": "https://github.com/fantuanmtf/mtf-coin",
  "metadataUri": "https://fantuanmtf.github.io/mtf-coin/metadata/token.json"
}
```

校验规则：

- `name` 最多 32 个 UTF-8 字节；
- `symbol` 最多 10 个 UTF-8 字节；
- `decimals` 0–9；
- `supply` 是正整数字符串，乘上 `10^decimals` 后不能超过 `u64`；
- `image` 和 `metadataUri` 必须是 HTTPS；
- 图片后缀支持 png/jpg/jpeg/gif/webp/svg/avif；
- `metadataUri` 最多 200 字符；
- `description` 最多 2000 个 UTF-8 字节。

改完 `token.config.json` 后必须重新生成 metadata：

```bash
npm run metadata:build
npm run metadata:check
npm run metadata:preflight  # 需要公网 metadata 已更新
```

### `.env`：部署参数

| 变量 | 默认 | 说明 |
|---|---|---|
| `CLUSTER` | `devnet` | `mainnet-beta` / `devnet` / `testnet` / `local` |
| `RPC_URL` | 集群公共 RPC | 自定义 RPC；含 API key 时不会写入状态文件 |
| `KEYPAIR_PATH` | `~/.config/solana/id.json` | 付款和初始 mint authority |
| `RECIPIENT_WALLET` | 无（真实部署必填） | 初始供应量接收者；metadata update authority 默认也是它 |
| `UPDATE_AUTHORITY` | `RECIPIENT_WALLET` | 可单独指定 metadata 更新权限 |
| `STATE_DIR` | `deployments` | 部署状态目录 |
| `RESUME_STATE` | 无 | 失败后要恢复的状态文件 |
| `REVOKE_MINT_AUTHORITY` | `true` | 是否撤销 mint authority |
| `REVOKE_FREEZE_AUTHORITY` | `true` | 是否撤销 freeze authority |
| `IMMUTABLE_METADATA` | `false` | 是否把 metadata 设为不可变 |
| `I_MEAN_MAINNET` | `no` | 主网真实部署必须精确为 `yes` |
| `AIRDROP` | `false` | 低余额时请求 devnet/testnet/local airdrop |
| `SKIP_METADATA_PREFLIGHT` | `0` | 仅本地 smoke 使用 |

### CLI 参数

```text
npm run dry-run
npm run create:devnet
npm run create:mainnet
npm run verify -- <state.json> [--allow-supply-increase | --expected-supply <uiAmount>]
npm run mint:more -- --state <state.json> --to <wallet> --amount <uiAmount> --confirm
npm run squads:mint -- status --multisig <pda> --mint <mint>

node src/create-token.js [flags]
node scripts/mint-more.js [flags]
node scripts/squads-mint.js [flags]

  --dry-run              只打印计划，不发送交易
  --confirm              执行真实部署
  --devnet               使用 devnet 集群
  --testnet              使用 testnet 集群
  --mainnet              使用 mainnet-beta 集群
  --local                使用本地 loopback RPC
  --recipient <pubkey>   覆盖 RECIPIENT_WALLET；update authority 默认跟随它
  --keypair <path>       覆盖 KEYPAIR_PATH
  --state-dir <dir>      覆盖 STATE_DIR
  --resume <path>        从失败状态恢复
  --metadata-uri <url>   覆盖 metadata URI
  --airdrop              请求测试币
  -h, --help             帮助
  -v, --version          版本
```

## Token 身份与元数据

### Logo

- `assets/logo.svg`：矢量源文件，适合继续编辑。
- `assets/logo-512.png`：链上 metadata 使用的 512×512 PNG。
- `assets/logo-256.png`：小尺寸备用。

钱包和浏览器对 SVG 的支持并不一致，所以链上只引用 PNG。矢量源文件保留在仓库里，方便以后导出新尺寸。

Logo 是原创的 🍥 鱼板内旋结构：深色圆角方形底、跨性别旗五段圆环、米白鱼板圆片、粉色内旋。没有 Bayer 十字、没有 Progynova 字样、没有包装复制。

### `metadata/token.json`

这个文件由 `npm run metadata:build` 生成，不要手改。它包含：

```json
{
  "name": "MtF Coin",
  "symbol": "MTF",
  "description": "...",
  "image": "https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png",
  "external_url": "https://github.com/fantuanmtf/mtf-coin",
  "properties": {
    "files": [
      {
        "uri": "https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png",
        "type": "image/png"
      }
    ],
    "category": "image"
  }
}
```

真实部署前，CLI 会：

1. 读取本地 `metadata/token.json`；
2. 用 `token.config.json` 重新构建一份，比较 SHA-256；
3. 抓取 `metadataUri` 指向的公开 JSON；
4. 检查 name/symbol/image/properties 与本地一致；
5. 不一致就拒绝部署。

### 托管方式：GitHub Pages

默认使用 GitHub Pages，从 `main` 根目录发布：

- metadata：<https://fantuanmtf.github.io/mtf-coin/metadata/token.json>
- image：<https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png>

这样做是因为：

- 免费、公开、无需额外账号；
- `.nojekyll` 已加入，Pages 按原样提供 JSON/PNG；
- 比 `raw.githubusercontent.com` 在部分网络更稳定。本项目开发网络访问 raw 会被重置，Pages 可以正常返回 200。

启用或重建 Pages：仓库 Settings → Pages → Build and deployment → Deploy from a branch → `main` / `/ (root)`。如果 fork 或改名，Pages URL 会变化，必须同步修改 `token.config.json` 的 `image` 和 `metadataUri`，运行 `npm run metadata:build`，并重新启用 Pages。

但要注意：**GitHub Pages 的 `main` 内容不是永久不可变的。** 即使链上 metadata 设为 immutable，URI 指向的 JSON 仍然可以被仓库维护者修改。对主网项目，更稳妥的做法是：

- 使用 Arweave / IPFS 的永久 URI；或
- 使用自己的 HTTPS 静态托管，并把内容哈希写进发布记录；或
- 如果坚持用 git 托管，使用 commit-pinned URL，并自行验证目标网络可达（`raw.githubusercontent.com` 在部分网络不可用）。

仓库默认配置适合 devnet 和早期测试；主网发布前请按 [docs/MAINNET_CHECKLIST.md](docs/MAINNET_CHECKLIST.md) 选择最终托管方式。

## 部署流程

`src/create-token.js` 的实际顺序：

1. 加载 `.env`、CLI 参数和 `token.config.json`。
2. 校验 keypair 权限（真实部署要求 `0600`，组/其他可读会拒绝）。
3. 校验 recipient、update authority、金额、metadata URI。
4. 读取 RPC genesis hash，确认集群。
5. 主网时要求 `I_MEAN_MAINNET=yes`。
6. 读取本地 metadata，抓取公网 metadata，做一致性预检。
7. 检查 payer 余额（至少 0.03 SOL；测试网可 `--airdrop`）。
8. 创建本次部署状态文件。
9. 依次执行六个步骤，每步保存状态。
10. 最后从链上重新读取并验证，标记 `complete`。

### 六步状态机

```text
createMint
  → createTokenAccount
  → mintSupply
  → createMetadata
  → setAuthorities
  → verify
```

每一步的状态是 `pending` / `running` / `done` / `failed`。如果中途失败：

- 状态文件保留失败步骤和错误；
- 不会自动重试；
- 不会创建第二个 mint；
- 修复问题后用 `--resume` 继续。

```bash
node src/create-token.js --resume deployments/devnet-20261204-120000-abc123.json --confirm
```

## 部署状态与恢复

状态文件示例（真实文件更长）：

```json
{
  "schemaVersion": 1,
  "status": "complete",
  "cluster": "devnet",
  "rpc": {
    "url": "https://api.devnet.solana.com",
    "host": "api.devnet.solana.com",
    "custom": false,
    "local": false
  },
  "payer": "...",
  "recipient": "...",
  "updateAuthority": "...",
  "immutableMetadata": false,
  "token": {
    "name": "MtF Coin",
    "symbol": "MTF",
    "decimals": 6,
    "supply": "1000000000",
    "metadataUri": "https://fantuanmtf.github.io/mtf-coin/metadata/token.json",
    "metadataSha256": "...",
    "image": "https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png"
  },
  "expectedAuthorities": {
    "mint": null,
    "freeze": null
  },
  "mint": "...",
  "pendingMint": null,
  "tokenAccount": "...",
  "metadata": "...",
  "signatures": {
    "createMint": "...",
    "createTokenAccount": "...",
    "mintSupply": "...",
    "createMetadata": "...",
    "setMintAuthority": "...",
    "setFreezeAuthority": "..."
  },
  "steps": {
    "createMint": "done",
    "createTokenAccount": "done",
    "mintSupply": "done",
    "createMetadata": "done",
    "setAuthorities": "done",
    "verify": "done"
  },
  "error": null
}
```

安全特性：

- 状态文件以 `wx` 创建，已存在就拒绝覆盖；
- 保存时写临时文件、`fsync`、再原子 rename；
- `deployments/` 目录 `0700`，文件 `0600`；
- **不保存 private key / secret key / mint keypair**；
- 自定义 RPC URL 只记录 `custom: true`，不记录 URL 或 API key；
- `rpc.url` 只保留公共集群 URL 和 loopback URL。

恢复时状态里的 cluster、payer、recipient、update authority、token name/symbol/decimals/supply、metadata URI 必须与当前配置完全一致，否则拒绝继续。

## 独立验证

```bash
npm run verify -- deployments/devnet-20261204-120000-abc123.json
```

验证脚本会：

1. 读取状态文件，要求 `status === "complete"`；
2. 从状态或 `RPC_URL` 得到 RPC；
3. 读取 genesis hash，确认与状态里的 cluster 一致；
4. 从链上读取 mint：decimals、supply、mint authority、freeze authority；
5. 从链上读取 ATA：mint、owner、amount；
6. 从链上读取 Metaplex metadata：PDA、name、symbol、URI；
7. 逐个检查状态里记录的交易是否存在且没有失败；
8. 打印人类可读摘要和 JSON。

它不需要私钥，不会发送交易。自定义 RPC 被脱敏时，必须显式设置 `RPC_URL`：

```bash
RPC_URL=https://your-rpc.example npm run verify -- deployments/mainnet-beta-....json
```

默认验证要求链上 supply **精确等于**部署状态里的供应量。如果你在部署后有意增发，用显式策略验证：

```bash
# 链上 supply >= 部署时的供应量；仍检查 mint/freeze authority、decimals、ATA owner 和 metadata。
npm run verify -- deployments/devnet-....json --allow-supply-increase

# 要求链上 supply 精确等于增发后的目标总量（UI 单位，必须 >= 部署状态供应量）。
npm run verify -- deployments/devnet-....json --expected-supply 1100000
```

`--allow-supply-increase` 和 `--expected-supply` 互斥。两种模式都不会再要求部署时的 recipient ATA 仍持有全部供应量；它们只要求 ATA 的 mint/owner 正确、余额不超过链上总供应量。摘要里的 `supplyCheck` 会记录 `mode`、部署时预期值、请求的预期值和实际链上值。

## 后续增发（mint-more）

只有在部署时**保留**了 mint authority，才能后续增发。仓库默认 `REVOKE_MINT_AUTHORITY=true`；如果你在部署前明确设置了 `REVOKE_MINT_AUTHORITY=false`，mint authority 会保留给 recipient（或你指定的 authority）。一旦撤销，任何工具都无法再增发。

`mint-more` 是独立于部署流程的受控增发工具，不会重跑部署、不会创建新 mint，也不会覆盖部署状态。它只支持**单个 keypair** 作为 mint authority；如果 mint authority 是 Squads v4 多签 vault，请使用下一节的 [`squads-mint`](#squads-多签增发squads-mint)。硬件钱包仍需要外部签名流程。

### 先做只读预检

不带 `--confirm` 时只读取链上数据并打印计划，不创建 ATA，也不发送交易：

```bash
npm run mint:more -- \
  --state deployments/devnet-20261204-120000-abc123.json \
  --to <recipient-wallet> \
  --amount 250000 \
  --keypair ./authority.json
```

也可以直接指定 mint：

```bash
npm run mint:more -- \
  --mint <mint-pubkey> \
  --to <recipient-wallet> \
  --amount 250000 \
  --keypair ./authority.json \
  --devnet
```

### 确认后发送

```bash
npm run mint:more -- \
  --state deployments/devnet-20261204-120000-abc123.json \
  --to <recipient-wallet> \
  --amount 100000 \
  --keypair ./authority.json \
  --max-supply 1100000000 \
  --confirm
```

主网必须同时满足：

- `--mainnet`（或状态文件记录的 cluster 是 mainnet-beta）；
- `--confirm`；
- 环境变量 `I_MEAN_MAINNET=yes`；
- RPC 返回的 genesis hash 确实是 mainnet；
- authority keypair 与链上 mint authority 完全一致。

示例：

```bash
I_MEAN_MAINNET=yes RPC_URL=https://your-mainnet-rpc.example \
  npm run mint:more -- \
  --mint <mint-pubkey> \
  --to <recipient-wallet> \
  --amount 100000 \
  --keypair ./authority.json \
  --mainnet \
  --max-supply 1100000000 \
  --confirm
```

### 参数

| 参数 | 说明 |
|---|---|
| `--state <path>` | 完整的部署状态；从中读取 mint、cluster、decimals，要求 `status=complete` |
| `--mint <pubkey>` | 直接指定 mint；与 `--state` 二选一 |
| `--to <pubkey>` | 接收钱包；其 ATA 不存在时自动创建 |
| `--amount <uiAmount>` | 人类可读数量，例如 `250000`、`250.5`；按链上 decimals 精确换算为 raw `u64` |
| `--max-supply <uiAmount>` | 可选总供应上限；`current supply + amount` 不得超过它 |
| `--keypair <path>` | mint authority keypair；同时支付手续费和 ATA rent；真实发送要求文件权限 `0600`，并确保有小额 SOL |
| `--rpc <url>` | RPC 端点；自定义 URL 不会出现在日志或审计文件中 |
| `--decimals <n>` | 可选预期 decimals；与链上不一致时拒绝 |
| `--devnet` / `--mainnet` / `--testnet` / `--local` | 选择集群；与状态文件冲突时拒绝 |
| `--confirm` | 真正创建 ATA 并发送 `mintTo`；省略时只做只读预检 |

### 安全检查

1. 读取 `--state` 或 `--mint`，要求状态完整（若使用状态文件）。
2. 校验 RPC 传输安全（HTTPS，或 loopback local），再读取 genesis hash 并调用 `assertExpectedNetwork`。
3. 主网发送额外要求 `I_MEAN_MAINNET=yes` 和 `--confirm`。
4. 读取 mint，要求 loaded keypair 等于链上 mint authority；已撤销时直接拒绝。
5. 校验 decimals（来自状态或 `--decimals`），拒绝 `<= 0`、超过 decimals 精度、超过 `u64` 的金额。
6. 可选 cap 检查：`current supply + amount <= maxSupply`；同时防止 supply 溢出 `u64`。
7. 只有 `--confirm` 才创建目标 ATA 并发送 `mintTo`。
8. 发送后重新读取 mint 和 ATA，验证 supply delta 与目标余额；不一致就报错。
9. 成功（或发送后验证失败）会写审计日志 `logs/mint-more-<timestamp>.json`，文件权限 `0600`，包含 mint、authority、recipient、amount、before/after supply、tx、cluster；不包含私钥，自定义 RPC 只记录 `custom: true`。

建议每次增发都使用 `--max-supply`，并在增发后用第二个 RPC 或 explorer 独立核对 supply 和 recipient 余额。

## Squads 多签增发（squads-mint）

当 mint authority 是 [Squads v4](https://squads.so) 的 vault PDA 时，`mint-more` 的单 keypair 签名模型不适用。`squads-mint` 使用 Squads v4 的 vault transaction / proposal 流程完成同样的 SPL `mintTo`：`propose` → 成员 `approve` → `execute`。

工具只信任链上 proposal：`approve` 和 `execute` 会解码 proposal 里的 vault transaction，实际 mint、recipient ATA 和金额都从链上指令读取，不接受命令行重新指定。执行后重新读取 supply 和 recipient 余额，要求两者的增量都精确等于 proposal 金额。

### 前置条件

- 一个 Squads v4 multisig（threshold 至少 1），成员 keypair 可用；
- vault PDA 是链上 mint authority；
- payer 有小额 SOL 支付 proposal rent、ATA rent 和手续费（propose 建议至少 0.02 SOL）；
- 成员 keypair 权限 `0600`；主网发送还需要 `I_MEAN_MAINNET=yes`。

### 1. 只读状态

```bash
npm run squads:mint -- status \
  --multisig <multisig-pda> \
  --vault <vault-pda> \
  --mint <mint> \
  --transaction-index <n> \
  --devnet
```

不带 `--transaction-index` 时显示 multisig 成员、threshold、当前/下一个 transaction index、vault、mint、supply 和 vault ATA 余额。带 index 时还会解码并显示对应 proposal 的状态、approvals 和 `mintTo` 内容。

### 2. 创建 proposal

不带 `--confirm` 时是只读预检，不创建 ATA、不发送交易：

```bash
npm run squads:mint -- propose \
  --multisig <multisig-pda> \
  --mint <mint> \
  --to <recipient-wallet> \
  --amount 1000000 \
  --max-supply 1100000 \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --devnet
```

确认后加 `--confirm`。propose 会：

1. 校验 multisig 账户确实属于 Squads v4 程序；
2. 从 multisig PDA 推导 vault，并要求它等于链上 mint authority；
3. 精确换算 UI 金额到 raw `u64`，检查 `--max-supply`；
4. 如果 recipient ATA 不存在，在**同一笔交易**里创建 ATA、vault transaction 和 proposal；
5. 发送后重新读取链上 proposal，确认 mint、destination 和 amount 与预检完全一致；
6. 打印 transaction index、proposal PDA、交易签名和审计日志路径。

### 3. 成员批准

每个成员用**自己的** keypair 运行一次：

```bash
npm run squads:mint -- approve \
  --multisig <multisig-pda> \
  --transaction-index <n> \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --devnet \
  --confirm
```

达到 threshold 后状态会变成 `Approved`。`--keypair` 可以重复，仅建议在受控的测试环境里一次提交多个成员签名；生产环境应让每个成员独立批准。

### 4. 执行并验证

```bash
npm run squads:mint -- execute \
  --multisig <multisig-pda> \
  --transaction-index <n> \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --devnet \
  --confirm
```

execute 会要求 proposal 状态是 `Approved`、destination ATA 存在、review 后 supply 没有变化；发送后要求：

- mint supply 增量精确等于 proposal 金额；
- recipient ATA 余额增量精确等于 proposal 金额；
- mint authority 仍然是 vault、decimals 未变。

### Mainnet

主网必须同时满足：

- `--mainnet`（并确认 RPC 返回的 genesis hash 是 mainnet）；
- `--confirm`；
- `I_MEAN_MAINNET=yes`；
- proposal 在链上可解码为唯一的 SPL `mintTo`，authority 是 vault，没有 address lookup table。

示例：

```bash
I_MEAN_MAINNET=yes RPC_URL=https://your-mainnet-rpc.example \
  npm run squads:mint -- propose \
  --multisig <multisig-pda> \
  --mint <mint> \
  --to <recipient-wallet> \
  --amount 1000000 \
  --max-supply 1100000 \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --mainnet \
  --confirm
```

### 安全与审计

- 所有 RPC 写操作都走 HTTP polling，不使用 WebSocket。
- 自定义 RPC URL 不出现在日志或审计文件中；错误信息里的 URL 会被替换为 `[redacted-url]`。
- `propose`、`approve`、`execute` 都写 `logs/squads-mint-<timestamp>.json`（`0600`），包含 multisig、vault、mint、金额、transaction index、proposal 状态、approvals、签名和 supply 前后值；不包含私钥。
- 失败或发送后验证失败也会写失败审计记录。
- 不在工具内自动“凑签名”：每个批准都必须由对应成员 keypair 签名。
- 官方 mint 和压力测试 mint 不应作为 devnet 演练目标；演练使用独立的测试 mint。

## 本地测试

### 单元 + 集成测试

```bash
npm test
```

覆盖：

- token 配置、UTF-8 字节限制、u64 供应量、HTTPS 校验；
- metadata 文档构建、哈希、预检；
- genesis hash 网络识别；
- 状态文件原子写入、拒绝覆盖、RPC 脱敏；
- 部署引擎的完整流程、失败恢复、幂等、权限转移、供应量校验；
- 独立验证（含增发后的 `--allow-supply-increase` / `--expected-supply` 策略）；
- mint-more 参数/金额/cap 解析、审计日志脱敏、bankrun 增发与权限/精度/cap 拒绝；
- squads-mint 参数、vault/member/authority 校验、proposal 指令解码、审计脱敏；
- off-curve PDA owner 的 ATA 推导与 bankrun 创建/增发回归。
- bankrun 集成（如果 `.local/mpl_token_metadata.so` 存在）。

### Bankrun（进程内，最快）

```bash
npm run fetch:mpl
npm run smoke:bankrun
npm run test:security
npm run test:mint-more
npm run test:squads
```

`fetch:mpl` 会从主网 RPC 拉取 Metaplex Token Metadata 程序到 `.local/`。这个目录被 gitignore。

如果只运行 `npm test` 而没有 `.so`，bankrun 测试会显示 skipped，不会假装通过。

`test:mint-more` 覆盖保留 mint authority 的正向增发、目标 ATA 创建、只读预检、未授权/撤销 authority、decimals 不匹配和 max-supply cap。`test:squads` 覆盖 CLI 参数、vault/member/authority 校验、链上 `mintTo` 解码、主网门和审计日志；Squads 的完整 propose/approve/execute 需要 devnet smoke。

### 安全红队测试

```bash
npm run test:security
torsocks npm run redteam:devnet -- --confirm
```

`test:security` 在 bankrun 里验证撤销 mint/freeze 权限、未授权转账/关闭账户、metadata 更新、immutable metadata 和 delegate 额度。

`redteam:devnet` 会**新发一个一次性 `MTF Red Team` / `MTFRT` 测试币**，撤销 mint/freeze 权限，然后发送 7 笔预期失败的攻击交易，并断言链上状态完全没变。它不会碰正式 mint `GK1...`，也不会使用 A2FL 的 1B 供应。需要 payer 至少有 0.03 SOL；报告写到 `logs/`（已 gitignore）。

如果本机访问公共 DevNet RPC 有问题，用 `torsocks` 包一层；也可以复用已有的红队状态：

```bash
npm run redteam:devnet -- --state deployments/redteam-devnet-....json --confirm
```

完整测试矩阵、钱包前端攻击面和主网注意事项见 [docs/SECURITY_TESTING.md](docs/SECURITY_TESTING.md)。

### 本地验证链（真实交易）

```bash
npm run get:solana          # 可选：下载 Solana 发布包
npm run fetch:mpl
npm run smoke:local
```

`smoke:local` 会：

- 找到 `solana-test-validator`（支持 `.local/solana-release/bin`、`.local/solana-src/target/release`、PATH）；
- 启动本地验证链；
- 加载 Metaplex 程序；
- 生成一次性测试 payer/recipient；
- 用**真实的** `src/create-token.js` 部署；
- 用 `scripts/verify-deployment.js` 独立验证；
- 把状态快照复制到 `logs/`。

所有测试私钥只存在于 `.local/`，被 gitignore，绝对不要用于主网。

### 语法检查

```bash
npm run check
```

它会递归检查 `src/`、`scripts/`、`test/` 下的所有 `.js` 文件，不需要手动维护文件列表。

### 源码包与交接

```bash
npm run package
```

`scripts/package.sh` 只打包当前 `HEAD` 中 git 跟踪的文件，生成 `dist/*-source.tar.xz` 和对应的 `.sha256`。它不会包含 `node_modules/`、`.env`、keypair、`deployments/`、`logs/`、`.local/` 或 validator 二进制。工作区不干净时会拒绝打包，避免把未提交的东西误当成发布内容。

离线验证器和本地链测试的详细步骤见 [HANDOFF.md](HANDOFF.md)。

## 主网前检查

完整清单见 [docs/MAINNET_CHECKLIST.md](docs/MAINNET_CHECKLIST.md)。最低要求：

- [ ] `token.config.json` 的 name/symbol/supply/description 已最终确认；
- [ ] `assets/logo-512.png` 已确认是最终版；
- [ ] `metadata/token.json` 已重新生成并提交；
- [ ] metadata URI 在无登录的浏览器里可以打开；
- [ ] image URL 在无登录的浏览器里可以打开；
- [ ] `RECIPIENT_WALLET` 是你控制的地址，且已核对至少两遍；
- [ ] payer 有足够 SOL（建议至少 0.05 SOL，留出余量）；
- [ ] `RPC_URL` 是可信主网 RPC，且你理解它可能记录请求；
- [ ] 使用专用 keypair，权限 `0600`，不在共享机器上；
- [ ] 先跑 `npm run dry-run`，再跑一次 devnet；
- [ ] 决定 `IMMUTABLE_METADATA`，并理解它只冻结链上 URI，不冻结 GitHub 内容；
- [ ] 阅读 [SECURITY.md](SECURITY.md)。

## 安全模型

### 已实现的防护

- **主网三层门**：cluster flag + genesis hash + `I_MEAN_MAINNET=yes`。
- **网络不匹配拒绝**：自定义 RPC、代理、错误 endpoint 都会被 genesis hash 检查拦住。
- **keypair 权限**：真实部署拒绝 group/world-readable 文件。
- **recipient 必填**：真实部署不允许默默把全部供应量留给 payer。
- **metadata 预检**：本地/远程 JSON 不一致就拒绝。
- **状态不覆盖**：每次部署独立文件，避免旧记录被静默覆盖。
- **失败不重开 mint**：`pendingMint` + mint 存在性检查。
- **RPC 脱敏**：API key 不进入状态文件。
- **默认撤销权限**：mint/freeze 默认撤销，供应量固定。
- **独立验证**：不依赖部署时内存，链上重新读取。

### 已知边界

- **RPC 是信任边界**：恶意 RPC 可以返回错误数据。使用可信 RPC，并在验证时换一个 RPC 复核。
- **GitHub Pages 内容可变**：见“托管方式的现实限制”。
- **Metadata immutable 不等于内容 immutable**：链上只冻结 URI。
- **依赖审计**：当前 `npm audit` 会报告 `@solana/web3.js` v1 依赖链里的 `bigint-buffer` 等问题（4 high / 13 moderate，其中包括 `@sqds/multisig` 自带的 `@solana/spl-token@0.3` 嵌套副本）。不要盲目运行 `npm audit fix`，它建议把 `@solana/spl-token` 降到 `0.1.8`，那会破坏兼容性。迁移到 web3.js v3 / `@solana/kit` 是后续独立任务。
- **本地 smoke 需要 Linux x86_64 validator**：CI 会跑单元/集成测试和独立的 bankrun job；真实 `solana-test-validator` smoke 是开发者机器上的额外检查。
- **部署引擎仍是单 keypair**：部署和 `mint-more` 用文件 keypair；保留 mint authority 后可以用 `squads:mint` 做 Squads v4 多签增发。硬件钱包仍需外部签名流程。

### 报告安全问题

请不要在公开 issue 里贴私钥、RPC key 或未修复的漏洞细节。见 [SECURITY.md](SECURITY.md)。

## 目录结构

```text
.
├── assets/
│   ├── logo.svg                 # 矢量源文件
│   ├── logo-512.png             # 链上 metadata 使用
│   └── logo-256.png
├── docs/
│   ├── ARCHITECTURE.md
│   └── MAINNET_CHECKLIST.md
├── metadata/
│   └── token.json               # 由 token.config.json 生成
├── scripts/
│   ├── build-metadata.js
│   ├── fetch-mpl-program.js
│   ├── get-solana-release.sh
│   ├── mint-more.js             # 单 keypair 受控增发 CLI
│   ├── squads-mint.js           # Squads 多签增发 CLI
│   ├── package.sh
│   ├── smoke-bankrun.js
│   ├── smoke-local.sh
│   └── verify-deployment.js
├── src/
│   ├── config.js                # 参数、env、keypair、校验
│   ├── create-token.js          # CLI 入口
│   ├── deploy/
│   │   ├── engine.js            # 六步状态机 + 链无关验证
│   │   ├── web3-chain.js        # 真实 Solana 适配器
│   │   └── bankrun-chain.js     # bankrun 适配器
│   ├── keygen.js
│   ├── metadata.js              # metadata 构建/校验/预检
│   ├── metaplex.js              # 共享 Metaplex 指令构建
│   ├── mint-more.js             # 单 keypair 增发校验、执行与审计
│   ├── squads-mint.js           # Squads proposal/approve/execute 与链上解码
│   ├── token-accounts.js        # 支持 off-curve PDA owner 的 ATA 推导
│   ├── network.js               # genesis hash / 网络门
│   ├── state.js                 # 原子状态文件 + RPC 脱敏
│   ├── verify.js
│   └── verify-deployment.js
├── test/
│   ├── integration/
│   ├── unit/
│   └── helpers/
├── token.config.json            # 唯一 token 身份
├── .env.example
├── .nvmrc
├── LICENSE
├── README.md
└── SECURITY.md
```

## 常见问题

### 为什么默认撤销 mint authority？

因为这是一个固定供应的社区 meme token。撤销后没有人能增发，持有者不需要信任某个地址“不会增发”。如果你确实需要增发，设置 `REVOKE_MINT_AUTHORITY=false`，并在社区文档里明确说明。

### 部署失败后可以再运行一次 `create:devnet` 吗？

不要。先看状态文件里的 `error.step` 和 `error.message`，修复后使用 `--resume`。重新运行会创建一个新的 mint，并可能覆盖你对旧部署的认知。

### 为什么 `deployment.json` 不见了？

新版本使用 `deployments/` 下的每次独立状态文件，避免根目录单文件被覆盖。旧的 `deployment.json` 是历史 smoke 产物，已被 gitignore。

### 为什么 `npm test` 里 bankrun 显示 skipped？

缺少 `.local/mpl_token_metadata.so`。运行 `npm run fetch:mpl` 后再试。它是可选的集成测试，不会假装通过。

### 可以把 `I_MEAN_MAINNET=yes` 写进 `.env` 然后一直留着吗？

不建议。主网部署完成后把它改回 `no`，避免下次误操作。主网门仍然会检查 genesis hash，但少一层人为确认总是更好。

### 这个 token 和补佳乐/Bayer 有关系吗？

没有。Logo 只参考了粉色内旋的视觉语言，是原创鱼板图案；没有使用 Bayer 十字、Progynova 字样或包装素材，也不含医疗声明。

## License 与免责声明

代码使用 [MIT License](LICENSE)。Logo 和文档也随仓库以 MIT 发布；如需单独使用 Logo，请保留来源说明。

MTF 是 meme token，**没有内在价值、没有资产背书、没有收益承诺、不是证券**。本项目不构成投资、财务、法律或医疗建议。部署和使用前请自行评估风险，并遵守你所在司法辖区的法律。
