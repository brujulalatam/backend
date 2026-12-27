import { OPERATION_RECORDER } from '@brujula/http';
import { Module } from '@nestjs/common';
import { OperationsController } from '@/modules/operations/operations.controller';
import { OperationsRecorder } from '@/modules/operations/operations.recorder';
import { OperationsService } from '@/modules/operations/operations.service';
import { OperationsStore } from '@/modules/operations/operations.store';

@Module({
  controllers: [OperationsController],
  providers: [OperationsStore, OperationsService, OperationsRecorder, { provide: OPERATION_RECORDER, useExisting: OperationsRecorder }],
  exports: [OPERATION_RECORDER],
})
export class OperationsModule {}
