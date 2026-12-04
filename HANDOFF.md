# MtF Coin 交接与离线验证

这个仓库的默认发布物是**源码包**，不是带 `node_modules`、验证器二进制和测试私钥的巨型压缩包。

```bash
npm run package
```

`scripts/package.sh` 只会打包当前 `HEAD` 里被 git 跟踪的文件，并生成：

- `dist/<name>-<version>-source.tar.xz`
- `dist/<name>-<version>-source.tar.xz.sha256`

它不会包含 `node_modules/`、`.env`、keypair、`deployments/`、`logs/`、`.local/` 或 validator 二进制。工作区不干净时会拒绝打包；只有明确想打包 `HEAD` 时才用 `ALLOW_DIRTY=1`。

## 本地快速验证

要求：Linux x86_64、Node.js 20+。

```bash
npm ci
npm run fetch:mpl
npm run smoke:local
```

如果本机没有 `solana-test-validator`，先运行：

```bash
npm run get:solana
```

`smoke:local` 会自动查找：

- `.local/solana-release/bin/solana-test-validator`
- `.local/solana-src/target/release/solana-test-validator`
- `.local/solana-src/validator/solana-test-validator`
- `PATH` 里的 `solana-test-validator`

成功时最后会打印 `SMOKE_TEST_OK`。日志在 `logs/smoke-local-*.log`，validator 日志在 `logs/validator-*.log`。

## 本地 smoke 做了什么

1. 启动本地验证器（端口 8899，`--reset` 重建测试账本）；
2. 加载 `.local/mpl_token_metadata.so`；
3. 给一次性测试钱包空投 SOL；
4. 用真实的 `src/create-token.js --local --confirm` 部署 `token.config.json`；
5. 把供应量铸造到测试收款地址；
6. 写入 Metaplex metadata；
7. 默认撤销 mint/freeze authority；
8. 用 `scripts/verify-deployment.js` 独立复核链上状态和全部交易签名。

状态文件在 `.local/smoke-local-state/<timestamp>/` 下，每个部署一个文件，不覆盖旧记录。测试私钥只存在于 `.local/`，已被 gitignore，绝对不要用于主网。

## 如果验证器不能运行

先看：

```bash
ldd .local/solana-src/target/release/solana-test-validator
```

如果缺少系统库，需要安装对应的运行库。若要重新编译：

```bash
cd .local/solana-src
export RUSTUP_TOOLCHAIN=1.75.0
export LIBCLANG_PATH=/usr/lib/llvm/22/lib64
export CARGO_BUILD_JOBS=2
export CXXFLAGS="-include cstdint"
cargo build --release -p solana-validator --bin solana-test-validator
```

`CXXFLAGS="-include cstdint"` 是为了绕过 GCC 16 下 RocksDB 8.1.1 缺少 `<cstdint>` 的编译错误。

## 主网部署

主网需要：

- 一个有 SOL 余额的 keypair（文件权限必须是 `600`）；
- 收款钱包地址；
- 可公开访问、内容与 `metadata/token.json` 完全一致的 HTTPS metadata；
- 可用的主网 RPC。

先阅读 [docs/MAINNET_CHECKLIST.md](docs/MAINNET_CHECKLIST.md)，然后：

```bash
CLUSTER=mainnet-beta I_MEAN_MAINNET=yes npm run create:mainnet
```

主网真实运行会：

- 先读取 RPC 的 genesis hash，确认它确实是 mainnet-beta；
- 要求 `I_MEAN_MAINNET=yes`；
- 校验 metadata 公网内容；
- 写入 `deployments/` 下的独立状态文件；
- 任一步失败都保留状态，可用 `--resume <state-file>` 继续，不会自动重新发一个 mint。

## 安全说明

- 不要把主网私钥、`.env`、RPC API key 打进任何压缩包。
- `deployments/` 下的状态文件只包含公开地址、签名和脱敏后的 RPC 信息；自定义 RPC URL 不会写入状态。
- 旧版本的根目录 `deployment.json` 不再使用，已被 gitignore。
- 发布前检查 `git status`，确认没有把本地测试产物加入暂存区。
