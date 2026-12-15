import { Module } from '@nestjs/common'
import { CrmModule } from '../crm/crm.module'
import { CashflowModule } from '../cashflow/cashflow.module'
import { OnboardingModule } from '../onboarding/onboarding.module'
import { GptController } from './gpt.controller'

// Leitura para o GPT personalizado (ver gpt.controller.ts)
@Module({
  imports: [CrmModule, CashflowModule, OnboardingModule],
  controllers: [GptController],
})
export class GptModule {}
