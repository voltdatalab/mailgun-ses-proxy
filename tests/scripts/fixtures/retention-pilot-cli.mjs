// Exercise the real CLI body and exit code with fixture transports only.
import { runRoutineCli } from '../../../scripts/retention-routine.mjs'
process.exitCode = await runRoutineCli(['nightly'],process.env,{
    root:process.argv[2],utcNow:() => Date.UTC(2025,0,1,1),report:async () => {},
    pilotWorker:async () => ({mode:'pilot',status:'partial',state:'partial_verified',reason:'time_budget',parts:0,rows:0,
        partP95Ms:null,partMaxMs:null,closeMs:null,waits:0,backlogStart:12,backlogEnd:12,backlogNet:0,
        pauseVerified:false,prefixReconciled:false,quarantineWriter:false}),
})
