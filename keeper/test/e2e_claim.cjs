const fs=require("fs");process.chdir(require("path").join(__dirname,".."));
const {Connection,Keypair,PublicKey}=require("@solana/web3.js");
const {AnchorProvider,Wallet}=require("@anchor-lang/core");
const {PmAmmClient}=require("@pm-amm/sdk");
const {getAssociatedTokenAddressSync}=require("@solana/spl-token");
const PROGRAM_ID=new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), USDC=new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const conn=new Connection("https://api.devnet.solana.com","confirmed");
const me=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("secrets/devnet-tester.json"))));
(async()=>{
 const c=PmAmmClient.fromProvider(new AnchorProvider(conn,new Wallet(me),{commitment:"confirmed"}),PROGRAM_ID,USDC);
 const mk=new PublicKey(fs.readFileSync("/tmp/e2e_market.txt","utf8").trim());
 for(let i=0;i<30;i++){const m=await c.fetchMarket(mk); if(m.resolved){console.log("resolved winner",m.winningSide===1?"FLINCH":"FREEZE");break} await new Promise(r=>setTimeout(r,5000))}
 const bal=async a=>{try{return Number((await conn.getTokenAccountBalance(a)).value.amount)/1e6}catch{return 0}};
 const u=getAssociatedTokenAddressSync(USDC,me.publicKey);
 console.log("before: usdc",await bal(u),"flinch",await bal(getAssociatedTokenAddressSync(c.yesMint(mk),me.publicKey)),"freeze",await bal(getAssociatedTokenAddressSync(c.noMint(mk),me.publicKey)));
 console.log("claim tx",await c.send.claimWinnings(mk));
 console.log("after: usdc",await bal(u),"flinch",await bal(getAssociatedTokenAddressSync(c.yesMint(mk),me.publicKey)),"freeze",await bal(getAssociatedTokenAddressSync(c.noMint(mk),me.publicKey)));
})().catch(e=>{console.error("ERR",e.message);process.exit(1)});
