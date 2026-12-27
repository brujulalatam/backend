import { Header } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf } from '@brujula/http';
import { StateStore } from '@/bot/state.store';
import {
  addSpend,
  BOT_STATE,
  claimThrottle,
  createUserToken,
  listInstallations,
  readBotStatus,
  readRouting,
  readSpend,
  releaseThrottle,
  savePullStatus,
  saveRouting,
  saveWorker,
} from '@/modules/bot/bot-state.docs';
import { BotStateService } from '@/modules/bot/bot-state.service';
import type { PullStatus } from '@/types';

@ApiResource(BOT_STATE)
export class BotStateController {
  constructor(
    private readonly bot: BotStateService,
    private readonly state: StateStore,
  ) {}

  @ApiEndpoint(listInstallations)
  installations() {
    return this.bot.installations();
  }

  @ApiEndpoint(createUserToken)
  @Header('Cache-Control', 'no-store')
  userToken(@Input() { params }: InputOf<typeof createUserToken>) {
    return this.bot.userToken(params.id);
  }

  @ApiEndpoint(readRouting)
  routing(@Input() { query }: InputOf<typeof readRouting>) {
    return this.state.getRouting(query.scope);
  }

  @ApiEndpoint(saveRouting)
  saveRouting(@Input() { body }: InputOf<typeof saveRouting>) {
    return this.bot.saveRouting(body.scope, body.stats, body.revision);
  }

  @ApiEndpoint(readSpend)
  spend() {
    return this.state.spendToday();
  }

  @ApiEndpoint(addSpend)
  addSpend(@Input() { body }: InputOf<typeof addSpend>) {
    return this.state.addSpend(body.usd);
  }

  @ApiEndpoint(claimThrottle)
  async claimThrottle(@Input() { body }: InputOf<typeof claimThrottle>) {
    return { claimed: await this.state.claimThrottle(body.key, body.intervalMs) };
  }

  @ApiEndpoint(releaseThrottle)
  async releaseThrottle(@Input() { body }: InputOf<typeof releaseThrottle>) {
    await this.state.releaseThrottle(body.key);
    return { released: true };
  }

  @ApiEndpoint(savePullStatus)
  async savePullStatus(@Input() { body }: InputOf<typeof savePullStatus>) {
    await this.state.putPullStatus(body as unknown as PullStatus);
    return { status: 'saved' };
  }

  @ApiEndpoint(saveWorker)
  async saveWorker(@Input() { body }: InputOf<typeof saveWorker>) {
    await this.state.workerHeartbeat(body);
    return { seen: true };
  }

  @ApiEndpoint(readBotStatus)
  status() {
    return this.bot.status();
  }
}
