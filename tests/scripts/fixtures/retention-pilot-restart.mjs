// Child-only offline crash fixture. Never import any worker DB adapter.
import { emptySmallLane } from './retention-small-lane.mjs'
import { runRoutine } from '../../../scripts/retention-routine.mjs'
const [root,scenario] = process.argv.slice(2)
const env = {RETENTION_LARGE_PILOT:'1',RETENTION_MODE:'apply',RETENTION_LIMIT:'1',NUCLEO_SITE_ID:'fixture',
    NUCLEO_PROXY_DATABASE_NAME:'p',NUCLEO_PROXY_SERVER_UUID:'11111111-1111-1111-1111-111111111111',
    NUCLEO_GHOST_DATABASE_NAME:'g',NUCLEO_GHOST_SERVER_UUID:'22222222-2222-2222-2222-222222222222'}
const result = await runRoutine(['nightly'],env,{...emptySmallLane(root,env),root,utcNow:() => Date.UTC(2025,0,1,1),report:async () => {},
    pilotWorker:async () => { if (scenario === 'crash') process.exit(83); throw Error('unexpected dispatch') }})
console.log(JSON.stringify(result))
