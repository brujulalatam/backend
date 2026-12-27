import { Res } from '@nestjs/common';
import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import type { Response } from 'express';
import { CurrentWallet } from '@/access/wallet.guard';
import { EscrowRunner } from '@/modules/escrows/escrow-runner.service';
import {
  createEscrow,
  downloadEscrowDelivery,
  ESCROWS,
  executeEscrow,
  getEscrow,
  getEscrowEvidence,
  getEscrowsConfig,
  listEscrows,
  prepareEscrowStep,
  verifyEscrowEvidence,
} from '@/modules/escrows/escrows.docs';
import { EscrowsService } from '@/modules/escrows/escrows.service';
import { EventStream } from '@/modules/shared/event-stream';

@UnavailableActions({
  update: 'The contract does not let anyone change an escrow. Its steps are at POST /api/v2/escrows/:task_id/transactions.',
  remove: 'Escrows are on Stellar and nobody can delete them.',
  item: '/:task_id',
})
@ApiResource(ESCROWS)
export class EscrowsController {
  constructor(
    private readonly escrows: EscrowsService,
    private readonly runner: EscrowRunner,
  ) {}

  @ApiEndpoint(getEscrowsConfig)
  config() {
    return this.escrows.config();
  }

  @ApiEndpoint(listEscrows)
  list(@Input() { query }: InputOf<typeof listEscrows>) {
    return this.escrows.list(query);
  }

  @ApiEndpoint(createEscrow)
  create(@CurrentWallet() wallet: string, @Input() { body }: InputOf<typeof createEscrow>) {
    return this.escrows.create(wallet, body);
  }

  @ApiEndpoint(getEscrow)
  get(@Input() { params }: InputOf<typeof getEscrow>) {
    return this.escrows.get(params.task_id);
  }

  @ApiEndpoint(prepareEscrowStep)
  prepareStep(@Input() { params, body }: InputOf<typeof prepareEscrowStep>) {
    return this.escrows.prepareStep(params.task_id, body);
  }

  @ApiEndpoint(executeEscrow)
  async execute(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof executeEscrow>, @Res() response: Response) {
    const work = await this.runner.start(wallet, params.task_id);
    return EventStream.run(response, (stream) => this.runner.run(work, stream));
  }

  @ApiEndpoint(getEscrowEvidence)
  evidence(@Input() { params }: InputOf<typeof getEscrowEvidence>) {
    return this.escrows.evidence(params.task_id, params.agent);
  }

  @ApiEndpoint(verifyEscrowEvidence)
  verify(@Input() { params, body }: InputOf<typeof verifyEscrowEvidence>) {
    return this.escrows.verify(params.task_id, params.agent, body.document, body.zip_base64);
  }

  @ApiEndpoint(downloadEscrowDelivery)
  package(@CurrentWallet() wallet: string, @Input() { params }: InputOf<typeof downloadEscrowDelivery>) {
    return this.escrows.package(wallet, params.task_id, params.agent);
  }
}
