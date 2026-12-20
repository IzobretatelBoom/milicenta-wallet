import { Args, Mutation, Query, Resolver } from '@nestjs/graphql';
import { WalletService } from './wallet.service.js';
import {
  DepositInput,
  TransactionType,
  TransferInput,
  UserType,
  WithdrawInput,
} from './wallet.types.js';

@Resolver(() => UserType)
export class WalletResolver {
  constructor(private readonly wallet: WalletService) {}

  @Query(() => UserType, { name: 'user' })
  getUser(
    @Args('name', { type: () => String }) name: string,
  ): Promise<UserType> {
    return this.wallet.getUser(name);
  }

  @Mutation(() => TransactionType)
  deposit(@Args('input') input: DepositInput): Promise<TransactionType> {
    return this.wallet.deposit(input);
  }

  @Mutation(() => TransactionType)
  withdraw(@Args('input') input: WithdrawInput): Promise<TransactionType> {
    return this.wallet.withdraw(input);
  }

  @Mutation(() => TransactionType)
  transfer(@Args('input') input: TransferInput): Promise<TransactionType> {
    return this.wallet.transfer(input);
  }
}
