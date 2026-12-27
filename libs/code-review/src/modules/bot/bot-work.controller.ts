import { ApiEndpoint, ApiResource, Input, type InputOf, UnavailableActions } from '@brujula/http';
import { BOT_FIXES, BOT_REPORTS, readBotFix, readBotReport, saveBotFix, saveBotReport } from '@/modules/bot/bot-work.docs';
import { BotWorkService } from '@/modules/bot/bot-work.service';
import type { ProjectReport, ReportFix } from '@/types';

@UnavailableActions({
  list: 'The bot reads the report of its job: people list them from their repository.',
  create: 'A report starts when a person asks for it on the dashboard.',
  remove: 'Reports are not deleted by hand: the last 30 of each repository are kept.',
})
@ApiResource(BOT_REPORTS)
export class BotReportsController {
  constructor(private readonly work: BotWorkService) {}

  @ApiEndpoint(readBotReport)
  get(@Input() { params }: InputOf<typeof readBotReport>) {
    return this.work.report(params.id);
  }

  @ApiEndpoint(saveBotReport)
  save(@Input() { params, body }: InputOf<typeof saveBotReport>) {
    return this.work.saveReport(params.id, body.report as unknown as ProjectReport, body.ledgerKey ?? null);
  }
}

@UnavailableActions({
  list: 'The bot reads the fix of its job: people see them in their report.',
  create: 'A fix starts when a person asks for it on the dashboard.',
  remove: 'A fix is part of its report and goes away with it.',
})
@ApiResource(BOT_FIXES)
export class BotFixesController {
  constructor(private readonly work: BotWorkService) {}

  @ApiEndpoint(readBotFix)
  get(@Input() { params }: InputOf<typeof readBotFix>) {
    return this.work.fix(params.id);
  }

  @ApiEndpoint(saveBotFix)
  save(@Input() { params, body }: InputOf<typeof saveBotFix>) {
    return this.work.saveFix(params.id, body.fix as unknown as ReportFix);
  }
}
