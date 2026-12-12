// Exercise the real CLI body and exit code with fixture transports only.
import { emptySmallLane } from './retention-small-lane.mjs'
import { runRoutineCli } from '../../../scripts/retention-routine.mjs'
process.exitCode = await runRoutineCli(['nightly'],process.env,{
    ...emptySmallLane(process.argv[2],process.env),root:process.argv[2],utcNow:() => Date.UTC(2025,0,1,1),report:async () => {},
    pilotWorker:async () => ({mode:'pilot',status:'partial',state:'partial_verified',reason:'time_budget',parts:0,rows:0,
        writeDispatched:false,partWriterMaxMs:null,partP95Ms:null,partMaxMs:null,closeMs:null,waits:0,backlogStart:null,backlogEnd:null,backlogNet:null,
        pauseVerified:false,prefixReconciled:false,quarantineWriter:false}),
})