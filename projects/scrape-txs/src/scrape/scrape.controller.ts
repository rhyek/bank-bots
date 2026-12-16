import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ZodSerializerDto } from 'nestjs-zod';
import { BANK_KEYS } from '~/bank-config/bank-keys';
import { ScrapeRunsService } from './scrape-runs.service';
import {
  BankKeyParamsDto,
  BatchDto,
  RunDto,
  RunIdParamsDto,
  ScrapeAllBodyDto,
  ScrapeBodyDto,
} from './scrape.dto';

@Controller('scrape')
export class ScrapeController {
  constructor(private readonly runs: ScrapeRunsService) {}

  /**
   * Starts a scrape of every bank, as one batch — one Bitwarden session, each site's logins in
   * turn, one history budget per site — and answers at once with the runs. This is what the daily
   * scheduled run calls (there is no in-app schedule). Banks already running are left to finish and
   * listed in `alreadyRunning`.
   */
  @Post()
  @HttpCode(202)
  @ZodSerializerDto(BatchDto)
  async startAll(@Body() body: ScrapeAllBodyDto) {
    const { started, alreadyRunning } = await this.runs.startBatch(
      BANK_KEYS.map((bankKey) => ({ bankKey, params: body })),
      'manual',
    );
    return { started, alreadyRunning };
  }

  /** Starts a scrape of one bank and answers at once; follow it with `GET /scrape/runs/:runId`. */
  @Post(':bankKey')
  @HttpCode(202)
  @ZodSerializerDto(RunDto)
  async start(@Param() { bankKey }: BankKeyParamsDto, @Body() body: ScrapeBodyDto) {
    const { started, alreadyRunning } = await this.runs.startBatch(
      [{ bankKey, params: body }],
      'manual',
    );
    const [run] = started;
    if (!run) {
      throw new ConflictException({
        statusCode: 409,
        message: `${bankKey} already has a scrape in progress`,
        runId: alreadyRunning[0]?.runId,
      });
    }
    return run;
  }

  @Get('runs')
  @ZodSerializerDto([RunDto])
  list() {
    return this.runs.list();
  }

  @Get('runs/:runId')
  @ZodSerializerDto(RunDto)
  async get(@Param() { runId }: RunIdParamsDto) {
    const run = await this.runs.get(runId);
    if (!run) {
      throw new NotFoundException(`No scrape run ${runId}`);
    }
    return run;
  }
}
