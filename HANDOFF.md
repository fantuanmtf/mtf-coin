# MtF Coin 本地测试链打包说明

这个压缩包包含：

- `src/`、`scripts/`、`assets/`、`metadata/`：发币和测试脚本
- `node_modules/`：已经装好的 Node 依赖，解压后可直接运行
- `.local/mpl_token_metadata.so`：Metaplex Token Metadata 程序
- `.local/test-ledger/`：本地测试链账本
- `.local/smoke-payer.json`、`.local/smoke-recipient.json`：测试用钱包（仅测试，不要用于主网）
- `.local/solana-src/target/release/solana-test-validator`：从源码编译的 Solana 1.18.26 本地验证器
- `logs/`：编译日志和本地链冒烟测试日志
- `deployment.json`：最近一次本地链测试的公开地址和交易签名

## 快速验证

要求：Linux x86_64，已安装 Node.js 20+。

```bash
tar -xJf mtf-coin-handoff-*.tar.xz
cd mtf-coin

SOLANA_TEST_VALIDATOR="$PWD/.local/solana-src/target/release/solana-test-validator" \
  bash scripts/smoke-local.sh
```

脚本会：

1. 启动本地验证器（端口 8899，`--reset` 重建测试账本）
2. 给测试钱包空投 2 SOL
3. 创建 mint、收款方 ATA、mint 1,000,000 枚代币
4. 写入 Metaplex metadata
5. 把 mint authority 转给收款方，撤销 freeze authority
6. 校验 mint、ATA、metadata 和全部交易签名

成功时最后会打印 `SMOKE_TEST_OK`。日志会写到 `logs/smoke-local-*.log`，验证器日志写到 `logs/validator-*.log`。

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

这个包只做了本地链测试，没有主网部署。主网需要：

- 一个有 SOL 余额的 keypair
- 收款钱包地址
- 可访问的 metadata JSON / 图片 URL
- 可用的主网 RPC

参考 `.env.example` 和 `README.md`。主网命令：

```bash
CLUSTER=mainnet-beta I_MEAN_MAINNET=yes npm run create:mainnet
```

## 安全说明

`.local/smoke-payer.json` 和 `.local/smoke-recipient.json` 是测试钱包，里面的 SOL 只在本地测试链有效。不要把它们用于主网，也不要把主网私钥打进压缩包。`deployment.json` 只包含公开地址和签名，不包含私钥。

## 校验

同目录下有：

- `mtf-coin-handoff-*.tar.xz.sha512`
- `mtf-coin-handoff-*.tar.xz.sha256`

校验命令：

```bash
sha512sum -c mtf-coin-handoff-*.tar.xz.sha512
sha256sum -c mtf-coin-handoff-*.tar.xz.sha256
```
