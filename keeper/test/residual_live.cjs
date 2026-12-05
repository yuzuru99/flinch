// Can the keeper claim LP residuals (YES+NO tokens) while a round is still live?
const fs=require("fs"),path=require("path");process.chdir(path.join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");const {AnchorProvider,Wallet}=require("@anchor-lang/core");const {PmAmmClient,decodeName}=require("@pm-amm/sdk");const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const kp=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-keeper.json"))));const conn=new Connection("https://api.devnet.solana.com","confirmed");
const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(kp),{commitment:"confirmed"}),new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{for(let i=0;i<20;i++){const all=await c.program.account.market.all([{memcmp:{offset:8,bytes:kp.publicKey.toBase58()}}]);const now=Math.floor(Date.now()/1000);
const m=all.filter(x=>!x.account.resolved&&x.account.endTs.toNumber()>now+40).sort((a,b)=>a.account.startTs-b.account.startTs)[0];
if(!m){await sleep(10000);continue}
console.log(decodeName(m.account.name),"left",m.account.endTs.toNumber()-now);
const bal=async mint=>{try{return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint,kp.publicKey))).value.amount)/1e6}catch{return 0}};
console.log("before yes",await bal(c.yesMint(m.publicKey)),"no",await bal(c.noMint(m.publicKey)));
try{console.log("claim",(await c.send.claimLpResiduals(m.publicKey)).slice(0,10))}catch(e){console.log("ERR",(e.message||"").slice(0,200))}
console.log("after yes",await bal(c.yesMint(m.publicKey)),"no",await bal(c.noMint(m.publicKey)));return}})()
