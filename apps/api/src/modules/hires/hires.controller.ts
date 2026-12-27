import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { Paid, type PaidCall } from '@/access/paid.guard';
import { CurrentWallet } from '@/access/wallet.guard';
import { HireRunner } from '@/modules/hires/hire-runner.service';
import { HireSettlements } from '@/modules/hires/hire-settlement.service';
import {
  createHire,
  executeHire,
  getHire,
  getHireEscrow,
  HIRES,
  linkHireEscrow,
  listHires,
  prepareDeposit,
  settleHire,
  submitDeposit,
} from '@/modules/hires/hires.docs';
import { HiresService } from '@/modules/hires/hires.service';
import { EventStream } from '@/modules/shared/event-stream';

@UnavailableActions({
  update: 'What was asked and paid does not change: hire again.',
  remove: 'A job that locked money is kept, so what happened to it can always be read.',
  item: '/:task_id',
})
@ApiResource(HIRES)
export class HiresController {
  constructor(
    private readonly hires: HiresService,
    private readonly runner: HireRunner,
    private readonly settlements: HireSettlements,
  ) {}

  @ApiEndpoint(listHires)
  list(@Input() { query }: InputOf<typeof listHires>) {
    return this.hires.list(query);
  }

  @ApiEndpoint(createHire)
  create(@Paid() paid: PaidCall, @Input() { body }: InputOf<typeof createHire>) {
    return this.hires.create(paid, body);
  }

  @ApiEndpoint(prepareDeposit)
  prepareDeposit(@Input() { body }: InputOf<typeof prepareDeposit>) {
    return this.hires.prepareDeposit(body);
  }

  @ApiEndpoint(submitDeposit)
  submitDeposit(@CurrentWallet() wallet: string, @Input() { body }: InputOf<typeof submitDeposit>) {
    return this.hires.submitDeposit(wallet, body);
  }

  @ApiEndpoint(getHire)
  get(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof getHire>) {
    return this.hires.get(wallet, params.task_id);
  }

  @ApiEndpoint(executeHire)
  async execute(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof executeHire>, @Res() response: Response) {
    const task = await this.runner.start(wallet, params.task_id);
    return EventStream.run(response, (stream) => this.runner.run(task, stream));
  }

  @ApiEndpoint(settleHire)
  settle(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof settleHire>) {
    return this.settlements.settle(wallet, params.task_id);
  }

  @ApiEndpoint(getHireEscrow)
  escrow(@Input() { params }: InputOf<typeof getHireEscrow>) {
    return this.hires.escrowOf(params.task_id);
  }

  @ApiEndpoint(linkHireEscrow)
  linkEscrow(@CurrentWallet() wallet: string, @Input() { params, body }: InputOf<typeof linkHireEscrow>) {
    return this.hires.linkEscrow(wallet, params.task_id, body.escrow_tx);
  }
}
