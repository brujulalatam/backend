import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { Paid, type PaidCall } from '@/access/paid.guard';
import { CurrentWallet } from '@/access/wallet.guard';
import { EventStream } from '@/modules/shared/event-stream';
import { createTeam, executeTeam, getTeam, settleTeam, TEAMS } from '@/modules/teams/teams.docs';
import { TeamsService } from '@/modules/teams/teams.service';

@UnavailableActions({
  list: 'Teams are private to the wallet that paid for them, and are read one by one with their id.',
  update: 'A team does not change once it is hired: hire another one.',
  remove: 'A job that locked money is kept, so what happened to it can always be read.',
  item: '/:task_id',
})
@ApiResource(TEAMS)
export class TeamsController {
  constructor(private readonly teams: TeamsService) {}

  @ApiEndpoint(createTeam)
  create(@Paid() paid: PaidCall, @Input() { body }: InputOf<typeof createTeam>) {
    return this.teams.create(paid, body);
  }

  @ApiEndpoint(getTeam)
  get(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof getTeam>) {
    return this.teams.get(wallet, params.task_id);
  }

  @ApiEndpoint(executeTeam)
  async execute(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof executeTeam>, @Res() response: Response) {
    const task = await this.teams.start(wallet, params.task_id);
    return EventStream.run(response, (stream) => this.teams.run(task, stream));
  }

  @ApiEndpoint(settleTeam)
  settle(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof settleTeam>) {
    return this.teams.settle(wallet, params.task_id);
  }
}
