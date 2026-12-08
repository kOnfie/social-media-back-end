import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ConsoleLogger, ValidationPipe } from '@nestjs/common';

import cookieParser from 'cookie-parser';
import { InternalServerErrorResponseDto } from './modules/auth/dto/internal-server-error-response.dto';

async function bootstrap() {
  const isProd = process.env.NODE_ENV === 'production';
  const app = await NestFactory.create(AppModule, {
    logger: new ConsoleLogger({ json: isProd, colors: !isProd }),
  });

  const configService = app.get(ConfigService);

  app.use(cookieParser());

  app.useGlobalPipes(
    new ValidationPipe({
      // не пропускає дані яких немає у DTO при запиті
      whitelist: true,
      // кидає 400 помилку якщо є дані яких немає у DTO при запиті
      forbidNonWhitelisted: true,
      // перетворює об'єкт з plain JSON-object одразу на інстанс класу DTO
      transform: true,
    }),
  );

  app.setGlobalPrefix('api/v1');

  const NODE_ENV = configService.get<string>('NODE_ENV');
  if (NODE_ENV === 'development') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Social Media Backend')
      .setDescription('REST API for Social Media')
      .setVersion('1.0')
      .addGlobalResponse({
        status: 500,
        description: 'Internal server error',
        type: InternalServerErrorResponseDto,
      })
      .build();

    const documentFactory = () =>
      SwaggerModule.createDocument(app, swaggerConfig);

    SwaggerModule.setup('api/docs', app, documentFactory);
  }

  const PORT = configService.get<string>('PORT') ?? 3004;

  await app.listen(PORT, () => {
    console.log(`
      =====================================
        
        Server are working on port ${PORT} | Environment: ${NODE_ENV}
        ${NODE_ENV === 'development' && `Swagger docs: http://localhost:${PORT}/api/docs`}

      =====================================
    `);
  });
}

bootstrap();
