import { ApiError, type PageWindow, pageOf } from '@brujula/http';
import { Injectable } from '@nestjs/common';
import type { Operation, OperationFilters, OperationsPage, OperationSummary } from '@/modules/operations/operations.interfaces';
import { OperationsStore } from '@/modules/operations/operations.store';

@Injectable()
export class OperationsService {
  constructor(private readonly store: OperationsStore) {}

  async list(query: PageWindow & OperationFilters): Promise<OperationsPage> {
    const { items, total } = await this.store.list(query);
    return pageOf(items, total, query);
  }

  async summary(filters: OperationFilters): Promise<{ items: OperationSummary[] }> {
    return { items: await this.store.summary(filters) };
  }

  async get(id: string): Promise<Operation> {
    const operation = await this.store.get(id);
    if (!operation) throw new ApiError('not_found');
    return operation;
  }
}
